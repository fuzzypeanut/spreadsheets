//! The rules for the values of a workbook. They are checked while the text is read, without building anything from it.
use super::*;
use std::{borrow::Cow, collections::HashSet, fmt};
use json::at_most;
use serde::{Deserializer, de::{DeserializeSeed, Error, IgnoredAny, MapAccess, SeqAccess, Visitor}};

pub(super) const MAX_ROWS: u32 = 1_048_576;
pub(super) const MAX_COLUMNS: u32 = 16_384;
pub(super) const CELLS: usize = 450_000;
const VALUES: usize = 4_000_000;
const DEPTH: usize = 24;
const TEXT: usize = 32_768;

pub(super) fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len()<=128 && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c,'_'|'-'))
}
pub(super) fn sheet_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count()<=128 && !name.chars().any(char::is_control)
}
fn read<'a,T: Deserialize<'a>>(text: &'a RawValue) -> Result<T,Fault> { serde_json::from_str(text.get()).map_err(|_| INVALID) }

/// Depth, amount, text length, forbidden keys and the form of colors and fonts, for every value of a workbook or an edit.
/// Returns the length of the text when every number is written out, as the database does.
pub(super) fn values(text: &[u8]) -> Result<usize,Fault> {
    let mut count = Count {values:VALUES,cells:CELLS};
    let mut reader = serde_json::Deserializer::from_slice(text);
    Values {rule:Rule::Object,depth:0,count:&mut count}.deserialize(&mut reader).map_err(|_| INVALID)?;
    reader.end().map_err(|_| INVALID)?;
    let limits = json::Limits {depth:DEPTH+2,values:usize::MAX,keys:usize::MAX};
    Ok(json::scan(text,&limits).map_err(|_| INVALID)?.written)
}

struct Count { values: usize, cells: usize }

#[derive(Clone, Copy, PartialEq)]
enum Rule { Any, Object, Objects, Cells, Color, MaybeColor, Scale, Colors, Font }

struct Values<'c> { rule: Rule, depth: usize, count: &'c mut Count }

impl Values<'_> {
    fn child(&mut self, rule: Rule) -> Values<'_> { Values {rule,depth:self.depth+1,count:&mut *self.count} }
    /// For a value that is not a text.
    fn other<E: Error>(self, null: bool) -> Result<(),E> {
        match self.rule {
            Rule::Any | Rule::Cells => Ok(()),
            Rule::MaybeColor | Rule::Objects if null => Ok(()),
            _ => Err(E::custom("unexpected value")),
        }
    }
}

impl<'de> DeserializeSeed<'de> for Values<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, reader: D) -> Result<(),D::Error> {
        if self.depth>DEPTH || self.count.values==0 { return Err(D::Error::custom("too many values")); }
        self.count.values -= 1;
        reader.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Values<'_> {
    type Value = ();
    fn expecting(&self, text: &mut fmt::Formatter) -> fmt::Result { text.write_str("a workbook value") }
    fn visit_unit<E: Error>(self) -> Result<(),E> { self.other(true) }
    fn visit_bool<E: Error>(self, _: bool) -> Result<(),E> { self.other(false) }
    fn visit_i64<E: Error>(self, _: i64) -> Result<(),E> { self.other(false) }
    fn visit_u64<E: Error>(self, _: u64) -> Result<(),E> { self.other(false) }
    fn visit_f64<E: Error>(self, _: f64) -> Result<(),E> { self.other(false) }
    fn visit_str<E: Error>(self, text: &str) -> Result<(),E> {
        let valid = text.len()<=TEXT && !text.contains('\0') && match self.rule {
            Rule::Any | Rule::Cells => true,
            Rule::Color | Rule::MaybeColor => color(text),
            Rule::Font => text.len()<=128 && text.chars().all(|c| c.is_alphanumeric() || matches!(c,' '|'-'|'_'|',')),
            Rule::Object | Rule::Objects | Rule::Scale | Rule::Colors => false,
        };
        if valid { Ok(()) } else { Err(E::custom("unexpected text")) }
    }
    fn visit_seq<A: SeqAccess<'de>>(mut self, mut items: A) -> Result<(),A::Error> {
        let (rule,mut left) = match self.rule {
            Rule::Any => (Rule::Any,usize::MAX),
            Rule::Objects => (Rule::Object,4096),
            Rule::Cells => (Rule::Any,self.count.cells),
            Rule::Colors => (Rule::Color,64),
            _ => return Err(A::Error::custom("unexpected list")),
        };
        while items.next_element_seed(self.child(rule))?.is_some() {
            if left==0 { return Err(A::Error::custom("too many items")); }
            left -= 1;
        }
        if self.rule==Rule::Cells { self.count.cells = left; }
        Ok(())
    }
    fn visit_map<A: MapAccess<'de>>(mut self, mut entries: A) -> Result<(),A::Error> {
        if !matches!(self.rule,Rule::Any | Rule::Object | Rule::Cells | Rule::Scale) { return Err(A::Error::custom("unexpected object")); }
        let mut left = 20_000;
        while let Some(key) = entries.next_key::<Cow<str>>()? {
            if left==0 || matches!(&*key,"__proto__"|"constructor"|"prototype") { return Err(A::Error::custom("unexpected key")); }
            left -= 1;
            let rule = match &*key {
                _ if self.rule==Rule::Scale => Rule::Color,
                "color"|"fill"|"tabColor" => Rule::MaybeColor,
                "scale" => Rule::Scale,
                "colors" => Rule::Colors,
                "font" => Rule::Font,
                // A list in the place of an object would also be read as one.
                "sheets"|"cells"|"names" if self.depth==0 => Rule::Objects,
                "cells" if self.depth==2 => Rule::Cells,
                "meta" if self.depth==2 => Rule::Object,
                "dims"|"frozen" if self.depth==3 => Rule::Object,
                _ => Rule::Any,
            };
            entries.next_value_seed(self.child(rule))?;
        }
        Ok(())
    }
}

fn color(text: &str) -> bool {
    text.strip_prefix('#').is_some_and(|hex| matches!(hex.len(),3|4|6|8) && hex.bytes().all(|c| c.is_ascii_hexdigit()))
}

/// A text of at most N bytes.
struct Text<'a,const N: usize>(Cow<'a,str>);
impl<'de: 'a,'a,const N: usize> Deserialize<'de> for Text<'a,N> {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self,D::Error> {
        #[derive(Deserialize)]
        struct Borrowed<'a>(#[serde(borrow)] Cow<'a,str>);
        let Borrowed(text) = Borrowed::deserialize(reader)?;
        if text.len()>N { return Err(D::Error::custom("the text is too long")); }
        Ok(Self(text))
    }
}

struct Object;
impl<'de> Deserialize<'de> for Object {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self,D::Error> {
        struct Entries;
        impl<'de> Visitor<'de> for Entries {
            type Value = Object;
            fn expecting(&self, text: &mut fmt::Formatter) -> fmt::Result { text.write_str("an object") }
            fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Object,A::Error> {
                while entries.next_entry::<IgnoredAny,IgnoredAny>()?.is_some() {}
                Ok(Object)
            }
        }
        reader.deserialize_map(Entries)
    }
}

/// A text, number, truth value or null.
enum Scalar<'a> { Empty, Text(Cow<'a,str>), Other(String) }
impl<'de: 'a,'a> Deserialize<'de> for Scalar<'a> {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self,D::Error> {
        struct Read;
        impl<'de> Visitor<'de> for Read {
            type Value = Scalar<'de>;
            fn expecting(&self, text: &mut fmt::Formatter) -> fmt::Result { text.write_str("a cell value") }
            fn visit_unit<E>(self) -> Result<Self::Value,E> { Ok(Scalar::Empty) }
            fn visit_bool<E>(self, value: bool) -> Result<Self::Value,E> { Ok(Scalar::Other(value.to_string())) }
            fn visit_i64<E>(self, value: i64) -> Result<Self::Value,E> { Ok(Scalar::Other(value.to_string())) }
            fn visit_u64<E>(self, value: u64) -> Result<Self::Value,E> { Ok(Scalar::Other(value.to_string())) }
            fn visit_f64<E>(self, value: f64) -> Result<Self::Value,E> { Ok(Scalar::Other(json!(value).to_string())) }
            fn visit_borrowed_str<E>(self, text: &'de str) -> Result<Self::Value,E> { Ok(Scalar::Text(Cow::Borrowed(text))) }
            fn visit_str<E>(self, text: &str) -> Result<Self::Value,E> { Ok(Scalar::Text(Cow::Owned(text.to_owned()))) }
        }
        reader.deserialize_any(Read)
    }
}

fn present<'de,D: Deserializer<'de>,T: Deserialize<'de>>(reader: D) -> Result<Option<T>,D::Error> { T::deserialize(reader).map(Some) }

/// Formula, value, style and note. A field that is present has a value of its kind.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Content<'a> {
    #[serde(borrow, default, deserialize_with="present")]
    f: Option<Text<'a,4096>>,
    #[serde(borrow, default, deserialize_with="present")]
    v: Option<Scalar<'a>>,
    #[serde(default, rename="s", deserialize_with="present")]
    _style: Option<Object>,
    #[serde(borrow, default, rename="note", deserialize_with="present")]
    _note: Option<Text<'a,TEXT>>,
}

pub(super) fn cell(data: &RawValue) -> Result<(),Fault> {
    if !data.get().starts_with('{') { return Err(INVALID); }
    read::<Content>(data).map(|_| ())
}

/// What the library shows of a cell.
pub(super) fn label(data: &RawValue) -> Option<String> {
    let content: Content = read(data).ok()?;
    let label = match (content.f,content.v) {
        (Some(Text(formula)),_) => format!("={formula}"),
        (None,Some(Scalar::Text(text))) => text.into_owned(),
        (None,Some(Scalar::Other(text))) => text,
        _ => return None,
    };
    Some(label.chars().take(24).collect())
}

/// A list of at most 20,000 entries, whose values were checked by `values`.
struct Entries;
impl<'de> Deserialize<'de> for Entries {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self,D::Error> {
        at_most::<_,IgnoredAny,20_000>(reader).map(|_| Self)
    }
}

#[derive(Deserialize)]
struct Axes { rows: u32, cols: u32 }

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
#[allow(dead_code)] // Reading the lists checks them.
struct Meta {
    merges: Entries, cond_formats: Entries, validations: Entries, charts: Entries, comments: Entries,
    row_sizes: Entries, col_sizes: Entries, hidden_rows: Entries, hidden_cols: Entries,
    dims: Axes, frozen: Axes, gridlines: bool,
}

pub(super) fn meta(text: &RawValue) -> Result<(),Fault> {
    let Meta {dims,frozen,..} = read(text)?;
    if dims.rows==0 || dims.rows>MAX_ROWS || dims.cols==0 || dims.cols>MAX_COLUMNS
        || frozen.rows>dims.rows || frozen.cols>dims.cols { return Err(INVALID); }
    Ok(())
}

pub(super) fn names(text: &RawValue, sheets: &HashSet<&str>) -> Result<(),Fault> {
    #[derive(Deserialize)]
    #[serde(rename_all="camelCase")]
    struct Name<'a> { #[serde(borrow, rename="name")] _name: Text<'a,TEXT>, sheet_id: String }
    #[derive(Deserialize)]
    struct Names<'a>(#[serde(borrow, deserialize_with="at_most::<_,_,4096>")] Vec<Name<'a>>);
    let Names(names) = read(text)?;
    if names.iter().all(|name| sheets.contains(name.sheet_id.as_str())) { Ok(()) } else { Err(INVALID) }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The editor has the same limits in src/model/limits.ts, and its tests read the same file.
    #[test]
    fn texts_shared_with_the_editor() {
        let examples: Vec<serde_json::Value> = serde_json::from_str(include_str!("stored-text.json")).unwrap();
        assert!(!examples.is_empty());
        for example in examples {
            let count = example["repeat"].as_u64().unwrap_or(0) as usize;
            let text = |key: &str| example[key].as_str().map(|text| text.to_owned() + &"é".repeat(count));
            let raw = |value: serde_json::Value| RawValue::from_string(value.to_string()).unwrap();
            let stored = if let Some(title) = text("title") {
                books::title(Some(&title)).is_ok()
            } else if let Some(name) = text("sheet") {
                sheet_name(&name)
            } else if example["dims"].is_object() || example["merges"].is_u64() {
                let or = |key: &str, other| if example[key].is_null() { other } else { example[key].clone() };
                let merges = vec![json!({}); example["merges"].as_u64().unwrap_or(0) as usize];
                meta(&raw(json!({"merges":merges,"condFormats":[],"validations":[],"charts":[],"comments":[],"rowSizes":[],
                    "colSizes":[],"hiddenRows":[],"hiddenCols":[],"gridlines":true,"dims":or("dims",json!({"rows":9,"cols":9})),
                    "frozen":or("frozen",json!({"rows":0,"cols":0}))}))).is_ok()
            } else if example["scale"].is_object() || example["colors"].is_array() {
                let key = if example["colors"].is_array() { "colors" } else { "scale" };
                values(json!({"rule":{key:example[key]}}).to_string().as_bytes()).is_ok()
            } else {
                let content = raw(match example["style"].as_str() {
                    Some(style) => json!({"s":{style:text("text")}}),
                    None => json!({example["key"].as_str().unwrap():text("text")}),
                });
                values(content.get().as_bytes()).is_ok() && cell(&content).is_ok()
            };
            assert_eq!(stored, example["stored"], "{example}");
        }
    }
}
