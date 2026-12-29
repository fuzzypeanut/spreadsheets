//! Large JSON within the memory of the service. Documents, Spreadsheets and Presentations use the same file.
//!
//! A general JSON tree can take many times the memory of its text. So: count first (`scan`), reserve the memory
//! (`Budget`), and only then build a compact tree (`Tree`), or none where nobody looks inside the content.
#![allow(dead_code)] // Each application uses its part.

use std::{borrow::Cow, collections::{BTreeMap, VecDeque}, fmt, future::poll_fn, ops::Index, pin::{Pin, pin}, sync::{Arc, Mutex, MutexGuard, atomic::{AtomicUsize, Ordering}},
    task::{Context, Poll}, time::Duration};
use axum::{body::{Body, Bytes, HttpBody}, extract::Request, middleware::Next, response::Response};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::{Error, MapAccess, SeqAccess, Visitor}};
use http_body::{Frame, SizeHint};
use serde_json::Number;
use tokio::{sync::{Notify, Semaphore, SemaphorePermit}, task::AbortHandle, time::Instant};
use uuid::Uuid;

/// What an application accepts: levels, values and keys together, and keys of one object.
pub struct Limits { pub depth: usize, pub values: usize, pub keys: usize }

/// The number of values and keys of a text, the memory that its `Tree` takes at most, without the text, and the length
/// of the text when every number is written out. PostgreSQL does that, so the last one counts for a stored content.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct Size { pub values: usize, pub bytes: usize, pub written: usize }

#[derive(Debug)]
pub struct Refused;

/// Counts without building or copying anything, and refuses a text beyond the limits. It bounds what `Tree::parse` takes
/// for the same text, also for a broken one. It does not replace parsing: it accepts some texts that are not JSON.
/// It refuses keys longer than any real one, and numbers that an editor cannot read as a finite value or that have
/// more places than such a value.
pub fn scan(source: &[u8], limits: &Limits) -> Result<Size, Refused> {
    let mut open: Vec<Open> = Vec::with_capacity(limits.depth);
    let mut meter = Meter::default();
    let (mut values, mut longest, mut at, mut written) = (1, 0, 0, source.len());
    while let Some(byte) = source.get(at) {
        at += 1;
        match byte {
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            b',' => { open.last_mut().ok_or(Refused)?.entry(&mut meter, limits)?; continue; }
            b':' => {
                open.last_mut().filter(|inner| inner.object).ok_or(Refused)?.pending = true;
                values += 2;
            }
            b'}' | b']' => {
                let mut done = open.pop().filter(|inner| inner.object == (*byte == b'}')).ok_or(Refused)?;
                done.entry(&mut meter, limits)?;
                meter.replace(done.capacity * done.size(), done.length * done.size());
            }
            _ => {
                if let Some(list) = open.last_mut().filter(|inner| !inner.object && !inner.pending) {
                    list.pending = true;
                    values += 1;
                }
                match byte {
                    b'{' | b'[' => {
                        if open.len() == limits.depth { return Err(Refused); }
                        open.push(Open { object: *byte == b'{', pending: false, length: 0, capacity: 0 });
                    }
                    b'"' => {
                        let start = at;
                        let key = open.last().is_some_and(|inner| inner.object && !inner.pending);
                        let mut escaped = false;
                        loop {
                            match source.get(at).ok_or(Refused)? {
                                b'"' => break,
                                b'\\' => { escaped = true; at += 2; }
                                _ => at += 1,
                            }
                            if key && at - start > MAX_KEY { return Err(Refused); }
                        }
                        // A text with escapes cannot be borrowed. The parser collects it once more.
                        if escaped {
                            meter.replace(0, at - start);
                            longest = longest.max(at - start);
                        }
                        at += 1;
                    }
                    b'-' | b'0'..=b'9' => {
                        let length = source[at..].iter().take_while(|byte| matches!(byte, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')).count();
                        let number = &source[at - 1..at + length];
                        if let Some(sign) = number.iter().position(|byte| matches!(byte, b'e' | b'E')) {
                            let places = number[sign + 1..].iter().filter(|byte| byte.is_ascii_digit())
                                .fold(0_usize, |sum, digit| sum.saturating_mul(10).saturating_add(usize::from(digit - b'0')));
                            if places > MAX_EXPONENT { return Err(Refused); }
                            written += places;
                        }
                        let value = str::from_utf8(number).ok().and_then(|number| number.parse::<f64>().ok());
                        if !value.is_some_and(f64::is_finite) { return Err(Refused); }
                        at += length;
                    }
                    _ => {}
                }
            }
        }
        if values > limits.values { return Err(Refused); }
    }
    if !open.is_empty() { return Err(Refused); }
    Ok(Size { values, bytes: meter.most + longest * 3, written })
}

const MAX_KEY: usize = 256;
/// The smallest finite value has 324 places.
const MAX_EXPONENT: usize = 340;

/// An object or list that is not closed yet.
struct Open { object: bool, pending: bool, length: usize, capacity: usize }

impl Open {
    fn size(&self) -> usize { if self.object { size_of::<(Cow<str>, Tree)>() } else { size_of::<Tree>() } }
    fn entry(&mut self, meter: &mut Meter, limits: &Limits) -> Result<(), Refused> {
        if !std::mem::take(&mut self.pending) { return Ok(()); }
        if self.length == self.capacity {
            let larger = (self.capacity * 2).max(4);
            meter.replace(self.capacity * self.size(), larger * self.size());
            self.capacity = larger;
        }
        self.length += 1;
        if self.object && self.length > limits.keys { return Err(Refused); }
        Ok(())
    }
}

/// Follows the memory that `Tree::parse` holds, with the room that the allocator adds.
#[derive(Default)]
struct Meter { held: usize, most: usize }

impl Meter {
    /// Both copies exist until the content has moved.
    fn replace(&mut self, old: usize, new: usize) {
        let taken = |bytes: usize| if bytes == 0 { 0 } else { bytes + bytes / 4 + 32 };
        self.held += taken(new);
        self.most = self.most.max(self.held);
        self.held -= taken(old);
    }
}

/// A JSON value that borrows its texts from the source and keeps objects as short lists.
#[derive(Debug, Clone, Default)]
pub enum Tree<'a> {
    #[default]
    Null,
    Bool(bool),
    Number(Number),
    Text(Cow<'a, str>),
    List(Box<[Tree<'a>]>),
    Object(Box<[(Cow<'a, str>, Tree<'a>)]>),
}

static NULL: Tree<'static> = Tree::Null;

impl<'a> Tree<'a> {
    /// For a text that `scan` accepted. Refuses an object that names a key twice.
    pub fn parse(source: &'a [u8]) -> Result<Self, Refused> { serde_json::from_slice(source).map_err(|_| Refused) }
    pub fn get(&self, key: &str) -> Option<&Tree<'a>> {
        self.as_object()?.iter().find(|(name, _)| name == key).map(|(_, value)| value)
    }
    pub fn as_object(&self) -> Option<&[(Cow<'a, str>, Tree<'a>)]> { if let Self::Object(entries) = self { Some(entries) } else { None } }
    pub fn as_array(&self) -> Option<&[Tree<'a>]> { if let Self::List(items) = self { Some(items) } else { None } }
    pub fn as_str(&self) -> Option<&str> { if let Self::Text(text) = self { Some(text) } else { None } }
    pub fn as_f64(&self) -> Option<f64> { if let Self::Number(number) = self { number.as_f64() } else { None } }
    pub fn as_i64(&self) -> Option<i64> { if let Self::Number(number) = self { number.as_i64() } else { None } }
    pub fn as_u64(&self) -> Option<u64> { if let Self::Number(number) = self { number.as_u64() } else { None } }
    pub fn as_bool(&self) -> Option<bool> { if let Self::Bool(value) = self { Some(*value) } else { None } }
    pub fn is_null(&self) -> bool { matches!(self, Self::Null) }
    pub fn is_boolean(&self) -> bool { matches!(self, Self::Bool(_)) }
    pub fn is_array(&self) -> bool { matches!(self, Self::List(_)) }
    pub fn is_object(&self) -> bool { matches!(self, Self::Object(_)) }
}

impl<'a> Index<&str> for Tree<'a> {
    type Output = Tree<'a>;
    fn index(&self, key: &str) -> &Tree<'a> { self.get(key).unwrap_or(&NULL) }
}

/// The order of the keys of an object does not matter.
impl<'b> PartialEq<Tree<'b>> for Tree<'_> {
    fn eq(&self, other: &Tree<'b>) -> bool {
        match (self, other) {
            (Self::Null, Tree::Null) => true,
            (Self::Bool(a), Tree::Bool(b)) => a == b,
            (Self::Number(a), Tree::Number(b)) => a == b,
            (Self::Text(a), Tree::Text(b)) => a == b,
            (Self::List(a), Tree::List(b)) => a == b,
            (Self::Object(a), Tree::Object(b)) => a.len() == b.len()
                && a.iter().all(|(key, value)| other.get(key).is_some_and(|same| value == same)),
            _ => false,
        }
    }
}
impl PartialEq<str> for Tree<'_> { fn eq(&self, text: &str) -> bool { self.as_str() == Some(text) } }
impl PartialEq<&str> for Tree<'_> { fn eq(&self, text: &&str) -> bool { self.as_str() == Some(text) } }
impl PartialEq<i64> for Tree<'_> { fn eq(&self, number: &i64) -> bool { self.as_i64() == Some(*number) } }

impl Serialize for Tree<'_> {
    fn serialize<S: Serializer>(&self, writer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Null => writer.serialize_unit(),
            Self::Bool(value) => writer.serialize_bool(*value),
            Self::Number(number) => number.serialize(writer),
            Self::Text(text) => writer.serialize_str(text),
            Self::List(items) => writer.collect_seq(items.iter()),
            Self::Object(entries) => writer.collect_map(entries.iter().map(|(key, value)| (key, value))),
        }
    }
}

impl<'de: 'a, 'a> Deserialize<'de> for Tree<'a> {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self, D::Error> { reader.deserialize_any(Build) }
}

struct Build;
impl<'de> Visitor<'de> for Build {
    type Value = Tree<'de>;
    fn expecting(&self, text: &mut fmt::Formatter) -> fmt::Result { text.write_str("JSON") }
    fn visit_unit<E>(self) -> Result<Self::Value, E> { Ok(Tree::Null) }
    fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E> { Ok(Tree::Bool(value)) }
    fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> { Ok(Tree::Number(value.into())) }
    fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> { Ok(Tree::Number(value.into())) }
    fn visit_f64<E: Error>(self, value: f64) -> Result<Self::Value, E> {
        Number::from_f64(value).map(Tree::Number).ok_or_else(|| E::custom("not a number"))
    }
    fn visit_borrowed_str<E>(self, text: &'de str) -> Result<Self::Value, E> { Ok(Tree::Text(Cow::Borrowed(text))) }
    fn visit_str<E>(self, text: &str) -> Result<Self::Value, E> { Ok(Tree::Text(Cow::Owned(text.to_owned()))) }
    fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Self::Value, A::Error> {
        let mut list = Vec::new();
        while let Some(item) = items.next_element()? { list.push(item); }
        Ok(Tree::List(list.into()))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Self::Value, A::Error> {
        let mut object: Vec<(Cow<'de, str>, Tree<'de>)> = Vec::new();
        while let Some(Key(key)) = entries.next_key()? {
            if object.iter().any(|(name, _)| *name == key) { return Err(A::Error::custom("a key appears twice")); }
            object.push((key, entries.next_value()?));
        }
        Ok(Tree::Object(object.into()))
    }
}

/// serde copies a `Cow` key unless it is asked to borrow.
struct Key<'a>(Cow<'a, str>);
impl<'de: 'a, 'a> Deserialize<'de> for Key<'a> {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self, D::Error> {
        struct Read;
        impl<'de> Visitor<'de> for Read {
            type Value = Key<'de>;
            fn expecting(&self, text: &mut fmt::Formatter) -> fmt::Result { text.write_str("a key") }
            fn visit_borrowed_str<E>(self, text: &'de str) -> Result<Self::Value, E> { Ok(Key(Cow::Borrowed(text))) }
            fn visit_str<E>(self, text: &str) -> Result<Self::Value, E> { Ok(Key(Cow::Owned(text.to_owned()))) }
        }
        reader.deserialize_str(Read)
    }
}

/// For a list field: stops reading at the first item beyond N.
pub fn at_most<'de, D: Deserializer<'de>, T: Deserialize<'de>, const N: usize>(reader: D) -> Result<Vec<T>, D::Error> {
    struct Items<T, const N: usize>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>, const N: usize> Visitor<'de> for Items<T, N> {
        type Value = Vec<T>;
        fn expecting(&self, text: &mut fmt::Formatter) -> fmt::Result { write!(text, "a list of at most {N} items") }
        fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Vec<T>, A::Error> {
            let mut list = Vec::new();
            while let Some(item) = items.next_element()? {
                if list.len() == N { return Err(A::Error::custom("too many items")); }
                list.push(item);
            }
            Ok(list)
        }
    }
    reader.deserialize_seq(Items::<T, N>(std::marker::PhantomData))
}

/// Removes the white space between the values of a valid JSON text. PostgreSQL adds some to stored content.
pub fn compact(mut text: Vec<u8>) -> Vec<u8> {
    let (mut quoted, mut escaped) = (false, false);
    text.retain(|byte| {
        if quoted {
            if escaped { escaped = false } else if *byte == b'\\' { escaped = true } else if *byte == b'"' { quoted = false }
            return true;
        }
        quoted = *byte == b'"';
        !matches!(byte, b' ' | b'\n' | b'\r' | b'\t')
    });
    text
}

const MIB: usize = 1024 * 1024;
/// How long a request waits for memory before it is refused for now.
pub const WAIT: Duration = Duration::from_secs(2);
/// Request bodies, from before they are read until the answer is ready. Always the first reservation.
pub static BODIES: Budget = Budget::new(32 * MIB);
/// Everything a request builds or loads. A request reserves once, with its full bound, and before it takes a database
/// connection. So a holder never waits for another one.
pub static WORK: Budget = Budget::new(176 * MIB);
/// Answers with stored content, until the client has taken them. A request that needs both reserves here before `WORK`.
pub static ANSWERS: Budget = Budget::new(64 * MIB);

/// PostgreSQL takes up to about 90 times the length of a dense JSON text to build its value. One server has the databases of
/// all applications, and all of them stop when it runs out of memory. So a service lets it build one large value at a time.
static TURN: Semaphore = Semaphore::const_new(1);
/// Smaller values can be built on all connections at once.
const SMALL: usize = 256 * 1024;

/// A request that stores a value of this length takes its turn after its memory and before its database connection, and
/// keeps it until its transaction has ended.
pub async fn turn(bytes: usize) -> Result<Option<SemaphorePermit<'static>>, Unavailable> {
    if bytes <= SMALL { return Ok(None); }
    match tokio::time::timeout(Duration::from_secs(10), TURN.acquire()).await {
        Ok(Ok(turn)) => Ok(Some(turn)),
        _ => Err(Unavailable::Busy),
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Unavailable { Busy, TooLarge }

/// Memory in bytes that all requests of the service share. One member can hold half of it, or one larger reservation.
pub struct Budget { total: usize, free: Semaphore, members: Mutex<BTreeMap<Uuid, Usage>>, changed: Notify, waiting: AtomicUsize, wanted: Notify }

/// What a member holds, and how many of their requests wait for it.
#[derive(Default)]
struct Usage { held: usize, waiting: usize }

/// The memory is free again when this is dropped.
pub struct Permit { budget: &'static Budget, share: Option<Share>, free: SemaphorePermit<'static> }

impl Permit {
    /// Gives back what is no longer needed.
    pub fn keep(&mut self, bytes: usize) {
        let more = self.free.num_permits().saturating_sub(bytes.div_ceil(UNIT));
        drop(self.free.split(more));
        if let Some(share) = &mut self.share { share.keep(bytes.min(share.bytes)); }
    }
}

/// Counts a request that waits, for its member's part or for the whole, also one that is given up.
struct Waiting { budget: &'static Budget, member: Option<Uuid> }

impl Waiting {
    fn new(budget: &'static Budget, member: Option<Uuid>) -> Self {
        match member {
            Some(member) => budget.usage(member, |usage| usage.waiting += 1),
            None => { budget.waiting.fetch_add(1, Ordering::Relaxed); }
        }
        budget.wanted.notify_waiters();
        Self { budget, member }
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        match self.member {
            Some(member) => self.budget.usage(member, |usage| usage.waiting -= 1),
            None => { self.budget.waiting.fetch_sub(1, Ordering::Relaxed); }
        }
    }
}

struct Share { budget: &'static Budget, member: Uuid, bytes: usize }

/// Semaphore permits are 32 bits wide; one stands for a KiB.
const UNIT: usize = 1024;

impl Budget {
    pub const fn new(total: usize) -> Self {
        Self { total, free: Semaphore::const_new(total / UNIT), members: Mutex::new(BTreeMap::new()),
            changed: Notify::const_new(), waiting: AtomicUsize::new(0), wanted: Notify::const_new() }
    }

    pub const fn total(&self) -> usize { self.total }

    pub async fn reserve(&'static self, member: Option<Uuid>, bytes: usize) -> Result<Permit, Unavailable> {
        self.reserve_within(WAIT, member, bytes).await
    }

    /// For a request that already holds a database connection.
    pub async fn reserve_now(&'static self, member: Option<Uuid>, bytes: usize) -> Result<Permit, Unavailable> {
        self.reserve_within(Duration::ZERO, member, bytes).await
    }

    async fn reserve_within(&'static self, wait: Duration, member: Option<Uuid>, bytes: usize) -> Result<Permit, Unavailable> {
        if bytes > self.total { return Err(Unavailable::TooLarge); }
        tokio::time::timeout(wait, async {
            let share = match member { Some(member) => Some(self.share(member, bytes).await), None => None };
            let units = bytes.div_ceil(UNIT) as u32;
            let free = if let Ok(free) = self.free.try_acquire_many(units) { free } else {
                let _waiting = Waiting::new(self, None);
                self.free.acquire_many(units).await.map_err(|_| Unavailable::Busy)?
            };
            Ok(Permit { budget: self, share, free })
        }).await.unwrap_or(Err(Unavailable::Busy))
    }

    fn usage<T>(&self, member: Uuid, change: impl FnOnce(&mut Usage) -> T) -> T {
        let mut members = self.members.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let usage = members.entry(member).or_default();
        let result = change(usage);
        if usage.held == 0 && usage.waiting == 0 { members.remove(&member); }
        result
    }

    async fn share(&'static self, member: Uuid, bytes: usize) -> Share {
        let mut waiting = None;
        loop {
            let mut changed = pin!(self.changed.notified());
            changed.as_mut().enable();
            let granted = self.usage(member, |usage| {
                let granted = usage.held == 0 || usage.held + bytes <= self.total / 2;
                if granted { usage.held += bytes; }
                granted
            });
            if granted { return Share { budget: self, member, bytes }; }
            waiting.get_or_insert_with(|| Waiting::new(self, Some(member)));
            changed.await;
        }
    }

    /// Resolves as soon as a request waits for memory that this member holds.
    async fn wanted(&self, member: Option<Uuid>) {
        loop {
            let mut wanted = pin!(self.wanted.notified());
            wanted.as_mut().enable();
            if self.waiting.load(Ordering::Relaxed) > 0 || member.is_some_and(|member| self.usage(member, |usage| usage.waiting > 0)) { return; }
            wanted.await;
        }
    }
}

impl Share {
    fn keep(&mut self, bytes: usize) {
        self.budget.usage(self.member, |usage| usage.held -= self.bytes - bytes);
        self.bytes = bytes;
        self.budget.changed.notify_waiters();
    }
}

impl Drop for Share {
    fn drop(&mut self) { self.keep(0); }
}

/// How long a body may take to arrive once its memory is reserved.
const ARRIVAL: Duration = Duration::from_secs(30);

/// Reserves the memory of a request body and reads it once, without a second copy. `limit` is the largest body of any
/// route.
pub async fn admit(limit: usize, request: Request, next: Next, refuse: fn(Unavailable) -> Response) -> Response {
    let length = request.body().size_hint().exact().map_or(limit, |length| usize::try_from(length).unwrap_or(usize::MAX));
    if length > limit { return refuse(Unavailable::TooLarge); }
    // Many small requests are cheaper than their bookkeeping.
    if length <= 16 * UNIT { return next.run(request).await; }
    let _permit = match BODIES.reserve(None, length).await {
        Ok(permit) => permit,
        Err(reason) => {
            // A client that is still sending would see a closed connection instead of the answer.
            let mut body = request.into_body();
            let _ = tokio::time::timeout(ARRIVAL, async {
                while let Some(Ok(_)) = poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await {}
            }).await;
            return refuse(reason);
        }
    };
    let (parts, mut body) = request.into_parts();
    let content = tokio::time::timeout(ARRIVAL, async {
        let mut content = Vec::with_capacity(length);
        while let Some(frame) = poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await {
            let Ok(data) = frame.map_err(|_| Unavailable::Busy)?.into_data() else { continue };
            if content.len() + data.len() > length { return Err(Unavailable::TooLarge); }
            content.extend_from_slice(&data);
        }
        Ok(content)
    }).await.unwrap_or(Err(Unavailable::Busy));
    match content {
        Ok(content) => next.run(Request::from_parts(parts, Body::from(content))).await,
        Err(reason) => refuse(reason),
    }
}

/// How long a client may take for an answer while another request waits for the memory: PATIENCE, and the time that what
/// it has taken needs at SLOWEST bytes a second (about 256 kbit/s). So a slow line keeps its answer, and a client that
/// stands still loses it.
struct Pace { patience: Duration, slowest: usize }
const PACE: Pace = Pace { patience: Duration::from_secs(30), slowest: 32 * 1024 };

/// An answer of several parts that keeps its reservation until the client has taken it.
pub fn answer(parts: impl IntoIterator<Item = String>, permit: Permit) -> Body {
    Body::new(Held::new(parts.into_iter().map(Bytes::from).collect(), Body::empty(), permit, PACE))
}

/// The same for an answer that is already complete.
pub fn hold(body: Body, permit: Permit) -> Body { Body::new(Held::new(VecDeque::new(), body, permit, PACE)) }

struct Held { content: Arc<Mutex<Option<Content>>>, watch: Option<AbortHandle> }

/// What the client has not taken yet. None when it was too slow.
struct Content { parts: VecDeque<Bytes>, rest: Body, _permit: Permit, taken: usize }

impl Held {
    fn new(parts: VecDeque<Bytes>, rest: Body, permit: Permit, pace: Pace) -> Self {
        let (budget, member) = (permit.budget, permit.share.as_ref().map(|share| share.member));
        let holds = permit.free.num_permits() > 0;
        let content = Arc::new(Mutex::new(Some(Content { parts, rest, _permit: permit, taken: 0 })));
        // The server does not ask for more while the client takes nothing, so another task looks after the time.
        let watch = holds.then(|| {
            let (content, start) = (content.clone(), Instant::now());
            tokio::spawn(async move {
                loop {
                    let taken = lock(&content).as_ref().map_or(0, |content| content.taken);
                    let due = start + pace.patience + Duration::from_secs_f64(taken as f64 / pace.slowest as f64);
                    if Instant::now() < due { tokio::time::sleep_until(due).await; continue; }
                    budget.wanted(member).await;
                    let mut content = lock(&content);
                    if content.as_ref().is_none_or(|content| content.taken == taken) {
                        let gone = content.take();
                        drop(content);
                        drop(gone);
                        return;
                    }
                }
            }).abort_handle()
        });
        Self { content, watch }
    }
}

fn lock(content: &Mutex<Option<Content>>) -> MutexGuard<'_, Option<Content>> { content.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) }

impl Drop for Held {
    fn drop(&mut self) {
        if let Some(watch) = &self.watch { watch.abort(); }
        // The aborted task may keep its reference for a moment.
        let content = lock(&self.content).take();
        drop(content);
    }
}

impl HttpBody for Held {
    type Data = Bytes;
    type Error = axum::Error;
    fn poll_frame(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, axum::Error>>> {
        let mut content = lock(&self.content);
        let Some(content) = content.as_mut() else { return Poll::Ready(Some(Err(axum::Error::new("the client took too long")))) };
        loop {
            // The server asks for the end of the body before it has sent a large part, so it gets small ones. They are
            // copies, or the last one that it still sends would keep the whole part in memory.
            if let Some(part) = content.parts.front_mut() {
                let piece = Bytes::copy_from_slice(&part.split_to(part.len().min(64 * UNIT)));
                if part.is_empty() { content.parts.pop_front(); }
                if piece.is_empty() { continue; }
                content.taken += piece.len();
                return Poll::Ready(Some(Ok(Frame::data(piece))));
            }
            match std::task::ready!(Pin::new(&mut content.rest).poll_frame(context)) {
                Some(Ok(frame)) => match frame.into_data() {
                    Ok(data) => content.parts.push_back(data),
                    Err(other) => return Poll::Ready(Some(Ok(other))),
                },
                end => return Poll::Ready(end),
            }
        }
    }
    fn is_end_stream(&self) -> bool {
        lock(&self.content).as_ref().is_some_and(|content| content.parts.iter().all(Bytes::is_empty) && content.rest.is_end_stream())
    }
    fn size_hint(&self) -> SizeHint {
        lock(&self.content).as_ref().map_or_else(SizeHint::new, |content| {
            let parts = content.parts.iter().map(|part| part.len() as u64).sum::<u64>();
            content.rest.size_hint().exact().map_or_else(SizeHint::new, |rest| SizeHint::with_exact(parts + rest))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits { depth: 4, values: 100, keys: 3 };

    #[test]
    fn counts_values_and_refuses_what_is_beyond_a_limit() {
        assert_eq!(scan(br#"{"a":[1,null,"x"]}"#, &LIMITS).unwrap().values, 6);
        assert!(scan(b"[[[[]]]]", &LIMITS).is_ok());
        assert!(scan(b"[[[[[]]]]]", &LIMITS).is_err());
        assert!(scan(format!("[{}1]", "1,".repeat(98)).as_bytes(), &LIMITS).is_ok());
        assert!(scan(format!("[{}1]", "1,".repeat(99)).as_bytes(), &LIMITS).is_err());
        assert!(scan(br#"{"a":1,"b":1,"c":1,"d":1}"#, &LIMITS).is_err());
        for number in ["1e309", "-1e309", "1E-16000", "0e-341", "-2.5e+0099999999999999999999999", "1-2"] { assert!(scan(format!("[{number}]").as_bytes(), &LIMITS).is_err(), "{number}"); }
        assert_eq!(scan(br#"[1e300,-5E-324,true,false,"1e999"]"#, &LIMITS).unwrap().written, 34 + 624);
        assert!(scan(format!(r#"{{"{}":1}}"#, "k".repeat(257)).as_bytes(), &LIMITS).is_err());
        assert!(scan(format!(r#"{{"k":"{}"}}"#, "k".repeat(257)).as_bytes(), &LIMITS).is_ok());
        // Signs within a text do not count.
        assert_eq!(scan(br#"["[,:\"{", 1]"#, &LIMITS).unwrap().values, 3);
        for broken in ["[1", "[1}", "]", r#"["a"#, r#"["a\"#] { assert!(scan(broken.as_bytes(), &LIMITS).is_err(), "{broken}"); }
        for broken in ["", "[1] 2", r#"{"a"}"#, "nul", "[1 2]"] { assert!(Tree::parse(broken.as_bytes()).is_err(), "{broken}"); }
    }

    fn held(tree: &Tree) -> usize {
        match tree {
            Tree::Text(Cow::Owned(text)) => text.capacity(),
            Tree::List(items) => items.len() * size_of::<Tree>() + items.iter().map(held).sum::<usize>(),
            Tree::Object(entries) => entries.len() * size_of::<(Cow<str>, Tree)>()
                + entries.iter().map(|(key, value)| held(value) + if let Cow::Owned(key) = key { key.capacity() } else { 0 }).sum::<usize>(),
            _ => 0,
        }
    }

    #[test]
    fn a_tree_takes_no_more_memory_than_counted() {
        let limits = Limits { depth: 8, values: 100_000, keys: 40 };
        let wide = format!("{{{}}}", (0..40).map(|n| format!(r#""k{n}":{n}"#)).collect::<Vec<_>>().join(","));
        for source in [format!("[{}0]", r#"{"a":1},"#.repeat(9_000)), format!("[{}0]", "[],".repeat(9_000)), wide,
                       format!("[{}0]", r#"{"a\n":"b\n"},"#.repeat(3_000)), "[1,2,3,4,5]".into(), r#""x""#.into()] {
            let counted = scan(source.as_bytes(), &limits).unwrap().bytes;
            let taken = held(&Tree::parse(source.as_bytes()).unwrap());
            assert!(taken <= counted, "{taken} > {counted}");
            assert!(counted <= source.len() * 40 + 512, "{counted} for {}", source.len());
        }
    }

    #[test]
    fn a_tree_borrows_compares_and_writes_like_the_text() {
        let source = r#"{"a":[1,2.5,-3,true,null],"b":"caf\/é","c":{"d":"x"}}"#;
        let tree = Tree::parse(source.as_bytes()).unwrap();
        assert!(matches!(&tree["c"]["d"], Tree::Text(Cow::Borrowed("x"))));
        assert_eq!(tree["b"], "caf/é");
        assert!(tree["missing"]["deeper"].is_null());
        assert_eq!(tree, Tree::parse(r#"{"c":{"d":"x"},"b":"caf/é","a":[1,2.5,-3,true,null]}"#.as_bytes()).unwrap());
        assert_ne!(tree, Tree::parse(br#"{"c":{"d":"x"},"b":"x","a":[1,2.5,-3,true,null]}"#).unwrap());
        assert_eq!(serde_json::to_value(&tree).unwrap(), serde_json::from_str::<serde_json::Value>(source).unwrap());
        assert!(Tree::parse(br#"{"a":1,"a":2}"#).is_err());
    }

    #[test]
    fn a_list_ends_at_its_limit() {
        #[derive(Deserialize)]
        struct Input { #[serde(deserialize_with = "at_most::<_, _, 2>")] items: Vec<i64> }
        assert_eq!(serde_json::from_str::<Input>(r#"{"items":[1,2]}"#).unwrap().items, [1, 2]);
        assert!(serde_json::from_str::<Input>(r#"{"items":[1,2,3]}"#).is_err());
    }

    #[tokio::test]
    async fn an_answer_holds_its_reservation_until_it_is_taken() {
        static SENT: Budget = Budget::new(400 * UNIT);
        let permit = SENT.reserve(None, 300 * UNIT).await.ok().unwrap();
        let mut body = answer(["[".into(), "x".repeat(100 * UNIT), "]".into()], permit);
        assert_eq!(body.size_hint().exact(), Some(100 * UNIT as u64 + 2));
        let (mut length, mut pieces) = (0, 0);
        while let Some(frame) = poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await {
            assert_eq!(SENT.free.available_permits(), 100);
            length += frame.unwrap().into_data().unwrap().len();
            pieces += 1;
        }
        drop(body);
        assert_eq!((length, pieces, SENT.free.available_permits()), (100 * UNIT + 2, 4, 400));
    }

    #[tokio::test]
    async fn a_client_that_stands_still_loses_its_answer_only_to_a_request_that_waits() {
        static SENT: Budget = Budget::new(200 * UNIT);
        let (soon, long) = (Duration::from_millis(50), Duration::from_millis(400));
        let member = Uuid::from_u128(1);
        let open = |slowest| async move {
            let permit = SENT.reserve(Some(member), 150 * UNIT).await.ok().unwrap();
            let mut body = Held::new([Bytes::from("x".repeat(150 * UNIT))].into(), Body::empty(), permit, Pace { patience: soon, slowest });
            assert!(poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await.unwrap().is_ok());
            body
        };
        let mut body = open(usize::MAX).await;
        tokio::time::sleep(long).await;
        assert_eq!(SENT.free.available_permits(), 50);
        assert!(poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await.unwrap().is_ok());
        // Another member waits for the whole, then the same one for their part.
        for waiting in [Uuid::from_u128(2), member] {
            assert!(SENT.reserve_within(long, Some(waiting), 100 * UNIT).await.is_ok());
            assert!(poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await.unwrap().is_err());
            assert!(!body.is_end_stream());
            body = open(usize::MAX).await;
        }
        drop(body);
        // At a rate that is not too slow the answer stays: one piece of 64 KiB lasts for 64 seconds here.
        let mut body = open(UNIT).await;
        assert_eq!(SENT.reserve_within(long, None, 100 * UNIT).await.err(), Some(Unavailable::Busy));
        assert!(poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await.unwrap().is_ok());
        drop(body);
        assert_eq!((SENT.free.available_permits(), SENT.waiting.load(Ordering::Relaxed)), (200, 0));
        assert!(SENT.members.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn one_large_value_is_stored_at_a_time() {
        let soon = Duration::from_millis(50);
        let first = turn(SMALL + 1).await.ok().unwrap();
        assert!(first.is_some());
        assert!(turn(SMALL).await.ok().unwrap().is_none());
        assert!(tokio::time::timeout(soon, turn(SMALL + 1)).await.is_err());
        drop(first);
        assert!(tokio::time::timeout(soon, turn(SMALL + 1)).await.is_ok_and(|turn| turn.is_ok()));
    }

    #[test]
    fn compact_text_keeps_white_space_in_strings() {
        let text = br#"{"a b": [1, 2], "c": " \" , \\", "d": "e: f"}"#.to_vec();
        assert_eq!(compact(text), br#"{"a b":[1,2],"c":" \" , \\","d":"e: f"}"#);
    }

    #[tokio::test]
    async fn requests_share_one_budget_and_one_member_cannot_take_all_of_it() {
        static SHARED: Budget = Budget::new(100 * UNIT);
        let soon = Duration::from_millis(20);
        let (a, b) = (Uuid::from_u128(1), Uuid::from_u128(2));
        assert_eq!(SHARED.reserve(Some(a), 101 * UNIT).await.err(), Some(Unavailable::TooLarge));
        let first = SHARED.reserve(Some(a), 40 * UNIT).await.ok().unwrap();
        assert_eq!(SHARED.reserve_within(soon, Some(a), 20 * UNIT).await.err(), Some(Unavailable::Busy));
        let mut more = SHARED.reserve(Some(a), 10 * UNIT).await.ok().unwrap();
        more.keep(0);
        let other = SHARED.reserve(Some(b), 60 * UNIT).await.ok().unwrap();
        assert_eq!(SHARED.reserve_within(soon, None, UNIT).await.err(), Some(Unavailable::Busy));
        // A waiting request goes on as soon as there is room.
        let (waited, ()) = tokio::join!(SHARED.reserve(Some(a), 30 * UNIT), async {
            tokio::time::sleep(soon).await;
            drop(first);
        });
        assert!(waited.is_ok());
        drop((waited, more, other));
        assert_eq!(SHARED.free.available_permits(), 100);
        assert!(SHARED.members.lock().unwrap().is_empty());
    }
}
