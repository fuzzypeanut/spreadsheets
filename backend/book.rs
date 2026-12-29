//! A workbook without a general JSON tree. A tree of the largest workbook takes more memory than the service has, so cells,
//! styles and sheet settings stay the text they arrived as, borrowed from it.
use super::*;
use std::collections::{BTreeMap, HashSet};
use json::at_most;
use serde::{Deserializer, ser::{SerializeStruct, SerializeTuple}};
use validation::{CELLS, MAX_COLUMNS, MAX_ROWS};

const FORMAT: &str = "fuzzypeanut-sheets";
const MAX_CELL_EDITS: usize = 50_000;
/// An edit that replaces or removes this many cells is a large change. A long cell counts as several.
pub(super) const LARGE: usize = 1000;

/// Room for the list of cells of a text, also while it grows. The smallest cell takes nine bytes of text.
pub(super) fn cells_of(text: usize) -> usize { (text * 8).min(CELLS * size_of::<Cell>() * 3) }

#[derive(Clone, Copy)]
pub(super) struct Cell<'a> { row: u32, col: u32, data: &'a RawValue }

impl Cell<'_> { fn place(&self) -> (u32,u32) { (self.row,self.col) } }

impl<'de: 'a, 'a> Deserialize<'de> for Cell<'a> {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self,D::Error> {
        let (row,col,data) = Deserialize::deserialize(reader)?;
        Ok(Self {row,col,data})
    }
}
impl Serialize for Cell<'_> {
    fn serialize<S: serde::Serializer>(&self, writer: S) -> Result<S::Ok,S::Error> {
        let mut cell = writer.serialize_tuple(3)?;
        cell.serialize_element(&self.row)?;
        cell.serialize_element(&self.col)?;
        cell.serialize_element(self.data)?;
        cell.end()
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Sheet<'a> {
    id: String,
    name: String,
    #[serde(borrow)]
    meta: &'a RawValue,
    #[serde(borrow, deserialize_with="at_most::<_,_,CELLS>")]
    cells: Vec<Cell<'a>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all="camelCase")]
pub(super) struct Book<'a> {
    format: String,
    version: u32,
    #[serde(default)]
    pub(super) title: Option<String>,
    #[serde(borrow)]
    names: &'a RawValue,
    #[serde(default)]
    active_sheet: Option<String>,
    #[serde(borrow, deserialize_with="at_most::<_,_,64>")]
    sheets: Vec<Sheet<'a>>,
}

impl Serialize for Book<'_> {
    fn serialize<S: serde::Serializer>(&self, writer: S) -> Result<S::Ok,S::Error> {
        let mut book = writer.serialize_struct("Book",6)?;
        book.serialize_field("format",&self.format)?;
        book.serialize_field("version",&self.version)?;
        if let Some(title) = &self.title { book.serialize_field("title",title)?; }
        book.serialize_field("names",self.names)?;
        if let Some(active) = &self.active_sheet { book.serialize_field("activeSheet",active)?; }
        book.serialize_field("sheets",&self.sheets)?;
        book.end()
    }
}

/// The bytes of OLD that NEW does not have, whatever their order is. PostgreSQL writes keys and spaces in its own way.
fn lost(old: &RawValue, new: Option<&RawValue>) -> usize {
    let mut counts = [0_i64; 256];
    for byte in old.get().bytes() { counts[byte as usize] += 1; }
    for byte in new.map_or("",RawValue::get).bytes() { counts[byte as usize] -= 1; }
    counts[b' ' as usize] = 0;
    counts.into_iter().map(|count| count.max(0) as usize).sum()
}

/// What PostgreSQL needs to build the JSON value of a workbook, in units of about 110 bytes. One server has the databases of all
/// applications, and all of them stop when it runs out of memory. A sheet of CELLS cells with a value and a style of
/// two attributes each fits. The densest content that is accepted takes about 1200 MB. A stored workbook can be above
/// this. It still opens, and changes that do not add to it are saved.
pub(super) const MAX_WORK: usize = 11_000_000;

/// Counts what would be written, and the work of PostgreSQL with it.
#[derive(Default)]
pub(super) struct Length {
    bytes: usize, blanks: usize, parts: usize, text: bool, escape: bool,
    depth: usize,
    /// The pairs of each object that is open. Accepted content is never as deep as this.
    pairs: [usize;32],
}

impl Length {
    pub(super) fn of(text: &[u8]) -> Self { let mut length = Self::default(); length.add(text); length }
    fn add(&mut self, data: &[u8]) {
        self.bytes += data.len();
        for byte in data {
            if self.text {
                match byte {
                    _ if self.escape => self.escape = false,
                    b'\\' => self.escape = true,
                    b'"' => self.text = false,
                    _ => {}
                }
            } else {
                // Measured: an empty object takes 660 bytes, an empty list 275, a pair in an object 250 and a number 140.
                match byte {
                    b'"' => self.text = true,
                    b'{' | b'[' => {
                        self.parts += if *byte==b'{' { 5 } else { 2 };
                        self.depth += 1;
                        if let Some(pairs) = self.pairs.get_mut(self.depth) { *pairs = 0; }
                    }
                    b'}' | b']' => self.depth = self.depth.saturating_sub(1),
                    b',' => self.parts += 1,
                    b':' => {
                        self.parts += 1;
                        if let Some(pairs) = self.pairs.get_mut(self.depth) {
                            *pairs += 1;
                            // PostgreSQL doubles the space for the pairs here, and the pairs so far do not cover that. From
                            // the 65th on they do.
                            if matches!(*pairs,5 | 9 | 17 | 33) { self.parts += *pairs*5/8; }
                        }
                    }
                    // The database writes them, members do not.
                    b' ' => self.blanks += 1,
                    _ => {}
                }
            }
        }
    }
    pub(super) fn work(&self) -> usize { self.parts + (self.bytes-self.blanks) / 20 }
}
impl std::io::Write for Length {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> { self.add(data); Ok(data.len()) }
    fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
}

impl<'a> Book<'a> {
    /// A workbook from a member. Nothing in it is unchecked afterwards.
    pub(super) fn accept(text: &'a [u8]) -> Result<Self,Fault> { Self::accept_up_to(text,MAX_WORK) }

    /// The same for a workbook that takes the place of one with this much work.
    pub(super) fn accept_up_to(text: &'a [u8], work: usize) -> Result<Self,Fault> {
        if validation::values(text)?>MAX_CONTENT { return Err(LIMIT); }
        if Length::of(text).work()>work.max(MAX_WORK) { return Err(DENSE); }
        let mut book = Self::stored(text).ok_or(INVALID)?;
        for sheet in &mut book.sheets {
            for cell in &sheet.cells { validation::cell(cell.data)?; }
            sort(&mut sheet.cells);
            if !sheet.cells.is_sorted_by(|a,b| a.place()<b.place()) { return Err(INVALID); }
        }
        book.check()?;
        Ok(book)
    }

    /// Stored content, which was checked when it was saved.
    pub(super) fn stored(text: &'a [u8]) -> Option<Self> { serde_json::from_slice(text).ok() }

    /// The rules that hold for the workbook as a whole, whatever part of it was changed.
    fn check(&self) -> Result<(),Fault> {
        if self.format!=FORMAT || self.version!=1 || self.sheets.is_empty() { return Err(INVALID); }
        let (mut ids,mut names) = (HashSet::new(),HashSet::new());
        let mut count = 0;
        for sheet in &self.sheets {
            if !validation::identifier(&sheet.id) || !ids.insert(sheet.id.as_str()) || !validation::sheet_name(&sheet.name)
                || !names.insert(sheet.name.to_lowercase()) { return Err(INVALID); }
            validation::meta(sheet.meta)?;
            count += sheet.cells.len();
            if count>CELLS || sheet.cells.iter().any(|cell| cell.row>=MAX_ROWS || cell.col>=MAX_COLUMNS) { return Err(INVALID); }
        }
        validation::names(self.names,&ids)?;
        if self.active_sheet.as_ref().is_some_and(|active| !ids.contains(active.as_str())) { return Err(INVALID); }
        Ok(())
    }

    /// Applies a saved edit. Returns how many cells and how many bytes of settings it replaces, and whether that is a large
    /// change: many cells, or a sheet that is not empty.
    pub(super) fn apply(&mut self, delta: Delta<'a>) -> Result<(usize,bool),Fault> {
        if delta.cells.0.iter().map(|edits| edits.entries.0.len()).sum::<usize>()>MAX_CELL_EDITS { return Err(INVALID); }
        let (mut replaced, mut settings, mut removed) = (0,0,false);
        if let Some(headers) = delta.sheets {
            if headers.0.is_empty() { return Err(INVALID); }
            let mut old: BTreeMap<_,_> = std::mem::take(&mut self.sheets).into_iter().map(|sheet| (sheet.id,(sheet.meta,sheet.cells))).collect();
            self.sheets = headers.0.into_iter().map(|SheetHeader {id,name,meta}| {
                let cells = old.remove(&id).map(|(before,cells)| { settings += lost(before,Some(meta)); cells }).unwrap_or_default();
                Sheet {id,name,meta,cells}
            }).collect();
            settings += old.values().map(|(meta,_)| lost(meta,None)).sum::<usize>();
            removed = old.values().any(|(_,cells)| !cells.is_empty());
        }
        if let Some(names) = delta.names { settings += lost(self.names,Some(names)); self.names = names; }
        if delta.active_sheet.is_some() { self.active_sheet = delta.active_sheet; }
        if delta.title.is_some() { self.title = delta.title; }

        let mut seen = HashSet::new();
        for edits in delta.cells.0 {
            if edits.entries.0.is_empty() || !seen.insert(edits.sheet.clone()) { return Err(INVALID); }
            let sheet = self.sheets.iter_mut().find(|sheet| sheet.id==edits.sheet).ok_or(INVALID)?;
            let mut changes = BTreeMap::new();
            for (row,col,data) in edits.entries.0 {
                if row>=MAX_ROWS || col>=MAX_COLUMNS || changes.insert((row,col),data).is_some() { return Err(INVALID); }
            }
            // One pass over the cells. A read replays up to 15 edits.
            let mut existing = std::mem::take(&mut sheet.cells);
            sort(&mut existing);
            let cells = &mut sheet.cells;
            cells.reserve_exact(existing.len()+changes.len());
            let added = |((row,col),data): ((u32,u32),Option<&'a RawValue>)| data.map(|data| Cell {row,col,data});
            let mut changes = changes.into_iter().peekable();
            for cell in existing {
                while let Some(change) = changes.next_if(|(place,_)| *place<cell.place()) { cells.extend(added(change)); }
                match changes.next_if(|(place,_)| *place==cell.place()) {
                    Some(change) => {
                        replaced += 1;
                        if cell.data.get().len()>256 { replaced += lost(cell.data,change.1)/32; }
                        cells.extend(added(change))
                    }
                    None => cells.push(cell),
                }
            }
            cells.extend(changes.filter_map(added));
        }
        Ok((replaced+settings,removed || replaced>=LARGE))
    }

    /// Applies an edit from a member, whose values were checked. Refuses it when the workbook would break a rule. Returns
    /// what `apply` returns.
    pub(super) fn edit(&mut self, delta: Delta<'a>) -> Result<(usize,bool),Fault> {
        let replaced = self.apply(delta)?;
        self.check()?;
        Ok(replaced)
    }

    /// The size of the text that `text` returns.
    pub(super) fn length(&self) -> Result<Length,Fault> {
        let mut length = Length::default();
        serde_json::to_writer(&mut length,self).map_err(|_| UNAVAILABLE)?;
        Ok(length)
    }

    /// Whether the workbook can be stored after an edit, when the database writes `more` bytes than `text` has. `before`
    /// returns the work of the workbook without the edit. It is only asked when it matters.
    pub(super) fn fits(&self, more: usize, before: impl FnOnce() -> Result<usize,Fault>) -> Result<(),Fault> {
        let length = self.length()?;
        if length.bytes+more>MAX_CONTENT { return Err(LIMIT); }
        if length.work()>MAX_WORK && length.work()>before()? { Err(DENSE) } else { Ok(()) }
    }

    pub(super) fn text(&self) -> Result<String,Fault> {
        let mut text = Vec::with_capacity(self.length()?.bytes);
        serde_json::to_writer(&mut text,self).map_err(|_| UNAVAILABLE)?;
        String::from_utf8(text).map_err(|_| UNAVAILABLE)
    }

    pub(super) fn has(&self, sheet: &str) -> bool { self.sheets.iter().any(|entry| entry.id==sheet) }

    /// The first cells of the first sheet, for the library.
    pub(super) fn preview(&self) -> Value {
        let mut grid = vec![vec![String::new();4];3];
        let mut visible = false;
        for cell in self.sheets.first().map_or(&[][..],|sheet| &sheet.cells) {
            if cell.row>=3 || cell.col>=4 { continue; }
            if let Some(label) = validation::label(cell.data) {
                grid[cell.row as usize][cell.col as usize] = label;
                visible = true;
            }
        }
        if visible { json!(grid) } else { json!([]) }
    }
}

fn sort(cells: &mut [Cell]) {
    if !cells.is_sorted_by_key(Cell::place) { cells.sort_unstable_by_key(Cell::place); }
}

struct List<T,const N: usize>(Vec<T>);
impl<'de,T: Deserialize<'de>,const N: usize> Deserialize<'de> for List<T,N> {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self,D::Error> { at_most::<_,_,N>(reader).map(Self) }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all="camelCase")]
pub(super) struct Delta<'a> {
    #[serde(borrow, default)]
    sheets: Option<List<SheetHeader<'a>,64>>,
    #[serde(borrow, default)]
    names: Option<&'a RawValue>,
    #[serde(default)]
    active_sheet: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(borrow)]
    cells: List<CellEdits<'a>,64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SheetHeader<'a> { id: String, name: String, #[serde(borrow)] meta: &'a RawValue }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CellEdits<'a> { sheet: String, #[serde(borrow)] entries: List<(u32,u32,Option<&'a RawValue>),MAX_CELL_EDITS> }

impl<'a> Delta<'a> {
    /// An edit from a member, and its length in the database.
    pub(super) fn accept(text: &'a [u8]) -> Result<(Self,usize),Fault> {
        let written = validation::values(text)?;
        let delta = Self::stored(text).ok_or(INVALID)?;
        for (_,_,data) in delta.cells.0.iter().flat_map(|edits| &edits.entries.0) {
            if let Some(data) = data { validation::cell(data)?; }
        }
        Ok((delta,written))
    }

    pub(super) fn stored(text: &'a [u8]) -> Option<Self> { serde_json::from_slice(text).ok() }
}

/// Several edits as one, in which the last change of a cell replaces the ones before it. Nothing when one of the edits
/// changes more than cells.
pub(super) fn join<'a>(changes: impl Iterator<Item=Option<Delta<'a>>>) -> Option<String> {
    let mut sheets: BTreeMap<String,BTreeMap<(u32,u32),Option<&RawValue>>> = BTreeMap::new();
    for change in changes {
        let delta = change?;
        if delta.sheets.is_some() || delta.names.is_some() || delta.active_sheet.is_some() || delta.title.is_some() { return None; }
        for edits in delta.cells.0 {
            sheets.entry(edits.sheet).or_default().extend(edits.entries.0.into_iter().map(|(row,col,data)| ((row,col),data)));
        }
    }
    #[derive(Serialize)]
    struct Joined<'a> { cells: Vec<Edits<'a>> }
    #[derive(Serialize)]
    struct Edits<'a> { sheet: String, entries: Vec<(u32,u32,Option<&'a RawValue>)> }
    let cells = sheets.into_iter().map(|(sheet,entries)| Edits {
        sheet,entries:entries.into_iter().map(|((row,col),data)| (row,col,data)).collect(),
    }).collect();
    serde_json::to_string(&Joined {cells}).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sheet(id: &str, name: &str, cells: &str) -> String {
        format!(r#"{{"id":"{id}","name":"{name}","cells":{cells},"meta":{{"merges":[],"condFormats":[],"validations":[],"charts":[],
            "comments":[],"rowSizes":[],"colSizes":[],"hiddenRows":[],"hiddenCols":[],"dims":{{"rows":100,"cols":20}},
            "frozen":{{"rows":0,"cols":0}},"gridlines":true}}}}"#)
    }
    fn workbook(sheets: &str) -> String {
        format!(r#"{{"format":"fuzzypeanut-sheets","version":1,"title":"Ledger","names":[],"sheets":[{sheets}]}}"#)
    }
    fn cells(cells: &str) -> String { workbook(&sheet("x","First",cells)) }
    fn accepted(text: &str) -> bool { Book::accept(text.as_bytes()).is_ok() }
    fn edited(text: &str, deltas: &[&str]) -> Result<Value,Fault> {
        let mut book = Book::accept(text.as_bytes())?;
        for delta in deltas { book.edit(Delta::accept(delta.as_bytes())?.0)?; }
        assert_eq!(book.text()?.len(),book.length()?.bytes);
        Ok(serde_json::from_str(&book.text()?).unwrap())
    }

    #[test]
    fn an_accepted_workbook_is_written_with_the_same_content() {
        let text = workbook(&[sheet("x","First",r##"[[2,1,{"f":"=A1","v":2.5,"s":{"color":"#fff","font":"Inter"},"note":"n\u00e9"}],[0,0,{"v":null}]]"##),
            sheet("y","Second","[]")].join(","));
        let mut expected: Value = serde_json::from_str(&text).unwrap();
        expected["sheets"][0]["cells"].as_array_mut().unwrap().reverse();
        assert_eq!(edited(&text,&[]).ok().unwrap(),expected);
    }

    #[test]
    fn refuses_what_breaks_a_rule() {
        assert!(accepted(&cells(r#"[[0,0,{"v":"x"}]]"#)));
        for broken in [
            r#"[[0,0,{"v":1}],[0,0,{"v":2}]]"#, r#"[[1048576,0,{}]]"#, r#"[[0,16384,{}]]"#, r#"[[0,0]]"#, r#"[[0,0,{},1]]"#, r#"[[0.5,0,{}]]"#,
            r#"[[0,0,[]]]"#, r#"[[0,0,null]]"#, r#"[[0,0,{"x":1}]]"#, r#"[[0,0,{"v":{}}]]"#, r#"[[0,0,{"v":[]}]]"#, r#"[[0,0,{"f":1}]]"#,
            r#"[[0,0,{"f":null}]]"#, r#"[[0,0,{"s":[]}]]"#, r#"[[0,0,{"note":1}]]"#, r#"[[0,0,{"v":"\u0000"}]]"#, r#"[[0,0,{"s":{"__proto__":1}}]]"#,
            r#"[[0,0,{"s":{"\u005f_proto__":1}}]]"#, r#"[[0,0,{"s":{"color":"url(x)"}}]]"#, r#"[[0,0,{"s":{"colors":["red"]}}]]"#,
            r#"[[0,0,{"s":{"scale":{"min":1}}}]]"#, r#"[[0,0,{"s":{"font":"a;b"}}]]"#,
        ] { assert!(!accepted(&cells(broken)),"{broken}"); }
        let long = |length: usize| format!(r#"[[0,0,{{"v":"{}"}}]]"#,"x".repeat(length));
        assert!(accepted(&cells(&long(32_768))) && !accepted(&cells(&long(32_769))));
        // The workbook, its sheets, the sheet, its cells, the cell, its data and the style are seven levels.
        let deep = |levels: usize| format!(r#"[[0,0,{{"s":{{"x":{}{}}}}}]]"#,"[".repeat(levels),"]".repeat(levels));
        assert!(accepted(&cells(&deep(18))) && !accepted(&cells(&deep(19))));

        let one = sheet("x","First","[]");
        for broken in ["".into(), format!("{one},{one}"), format!("{one},{}",sheet("y","FIRST","[]")), sheet("a b","First","[]"), sheet("x"," ","[]"),
            r#"["x","First",{},[]]"#.into(), one.replace(r#""rows":100"#,r#""rows":0"#), one.replace(r#""gridlines":true"#,r#""gridlines":1"#),
            one.replace(r#"{"rows":0,"cols":0}"#,"[0,0]"), one.replace(r#""merges":[],"#,""), one.replace(r#""merges":[]"#,r#""merges":{}"#),
            one.replace(r#""id""#,r#""more":1,"id""#)] {
            assert!(!accepted(&workbook(&broken)),"{broken}");
        }
        let named = |names: &str| workbook(&one).replace(r#""names":[]"#,&format!(r#""names":{names}"#));
        assert!(accepted(&named(r#"[{"name":"total","sheetId":"x","range":"A1"}]"#)));
        for broken in ["{}",r#"[["total","x"]]"#,r#"[{"name":"total","sheetId":"z"}]"#,r#"[{"name":1,"sheetId":"x"}]"#] {
            assert!(!accepted(&named(broken)),"{broken}");
        }
        assert!(!accepted(&workbook(&one).replace(r#""version":1"#,r#""version":2"#)));
        assert!(!accepted(&workbook(&one).replace(r#""version":1"#,r#""version":1,"activeSheet":"z""#)));
        assert!(!accepted(&format!("{}x",workbook(&one))));
    }

    #[test]
    fn refuses_too_many_values_or_cells() {
        let many = |count: usize| cells(&format!(r#"[[0,0,{{"s":{{"x":[{}1]}}}}]]"#,"1,".repeat(count)));
        assert!(accepted(&many(3_999_000)) && !accepted(&many(4_000_000)));
        let filled = |count: usize| sheet("x","First",&format!("[{}]",(0..count).map(|n| format!("[{},{},{{}}]",n/100,n%100)).collect::<Vec<_>>().join(",")));
        assert!(accepted(&workbook(&filled(450_000))) && !accepted(&workbook(&filled(450_001))));
        assert!(!accepted(&workbook(&format!("{},{}",filled(450_000),sheet("y","Second",r#"[[0,0,{}]]"#)))));
    }

    #[test]
    fn edits_replay_sparse_cells_and_sheets() {
        let one: Value = serde_json::from_str(&sheet("x","x","[]")).unwrap();
        let sheets = r#"{"title":"Renamed","names":[],"sheets":[{"id":"y","name":"Second","meta":META},{"id":"x","name":"First","meta":META}],
            "cells":[{"sheet":"y","entries":[[0,0,{"v":true}]]}]}"#.replace("META",&one["meta"].to_string());
        let result = edited(&cells(r#"[[0,0,{"v":1}],[2,2,{"v":3}]]"#),&[
            r#"{"cells":[{"sheet":"x","entries":[[0,0,{"v":2}],[1,3,{"f":"=A1"}],[2,2,null],[9,9,null]]}]}"#, &sheets]).ok().unwrap();
        assert_eq!(result["title"],"Renamed");
        assert_eq!(result["sheets"][0]["cells"],json!([[0,0,{"v":true}]]));
        assert_eq!(result["sheets"][1]["cells"],json!([[0,0,{"v":2}],[1,3,{"f":"=A1"}]]));
    }

    #[test]
    fn edits_merge_into_cells_in_any_stored_order() {
        let text = cells(r#"[[5,0,{"v":5}],[0,3,{"v":3}],[2,1,{"v":21}],[2,0,{"v":20}]]"#);
        let mut book = Book::stored(text.as_bytes()).unwrap();
        let delta = Delta::stored(br#"{"cells":[{"sheet":"x","entries":[[2,1,{"v":0}],[0,0,{"v":1}],[9,0,{"v":9}],[5,0,null]]}]}"#).unwrap();
        assert!(book.apply(delta).is_ok());
        let result: Value = serde_json::from_str(&book.text().ok().unwrap()).unwrap();
        assert_eq!(result["sheets"][0]["cells"],json!([[0,0,{"v":1}],[0,3,{"v":3}],[2,0,{"v":20}],[2,1,{"v":0}],[9,0,{"v":9}]]));
    }

    #[test]
    fn knows_an_edit_that_replaces_a_large_part() {
        let filled = |count: usize, data: &str| (0..count).map(|row| format!("[{row},0,{data}]")).collect::<Vec<_>>().join(",");
        let replaced = |text: &str, delta: &str| Book::accept(text.as_bytes()).ok().unwrap().edit(Delta::accept(delta.as_bytes()).ok().unwrap().0).ok().unwrap();
        let large = |text: &str, delta: &str| replaced(text,delta).1;
        let text = cells(&format!("[{}]",filled(LARGE,r#"{"v":1}"#)));
        let changed = |count: usize| format!(r#"{{"cells":[{{"sheet":"x","entries":[{}]}}]}}"#,filled(count,"null"));
        assert!(large(&text,&changed(LARGE)) && !large(&text,&changed(LARGE-1)));
        // New cells replace nothing.
        assert!(!large(&cells("[]"),&changed(LARGE)));
        let one: Value = serde_json::from_str(&sheet("x","x","[]")).unwrap();
        let other = format!(r#"{{"cells":[],"sheets":[{{"id":"y","name":"Other","meta":{}}}]}}"#,one["meta"]);
        assert!(large(&cells(r#"[[0,0,{"v":1}]]"#),&other) && !large(&cells("[]"),&other));
        // A long text counts as several cells. Another order of its keys and more spaces are no change.
        let long = cells(&format!(r#"[[0,0,{{"v":"{}","note":"n"}}]]"#,"x".repeat(32_000)));
        assert!(large(&long,&changed(1)));
        assert_eq!(replaced(&long,&format!(r#"{{"cells":[{{"sheet":"x","entries":[[0,0,{{"note": "n", "v": "{}"}}]]}}]}}"#,"x".repeat(32_000))),(1,false));
        // A name that goes away counts with its bytes, and is no large change.
        let named = cells("[]").replacen(r#""names":[]"#,r#""names":[{"name":"Total","sheetId":"x"}]"#,1);
        assert_eq!(replaced(&named,r#"{"cells":[],"names":[]}"#),(30,false));
    }

    #[test]
    fn refuses_a_workbook_that_takes_too_much_memory_in_the_database() {
        let list = |count: usize, item: &str| format!("[{}0]",item.repeat(count));
        let styled = |list: &str| cells(&format!(r#"[[0,0,{{"v":1,"s":{{"x":{list}}}}}]]"#));
        // Objects take more than numbers.
        assert!(accepted(&styled(&list(3_900_000,"1,"))) && accepted(&styled(&list(1_000_000,r#"{"a":1},"#))));
        let dense = styled(&list(1_990_000,r#"{"a":1},"#));
        assert!(!accepted(&dense) && !accepted(&styled(&list(1_900_000,"{},"))));
        // Objects take more than their pairs, just after the space for the pairs was doubled.
        let object = |count: usize| format!("{{{}}},",(0..count).map(|key| format!(r#""{key}":1"#)).collect::<Vec<_>>().join(","));
        for (pairs,most) in [(5,560_000),(9,324_000),(17,174_000),(33,90_000)] {
            assert!(accepted(&styled(&list(most,&object(pairs)))),"{pairs}");
            assert!(!accepted(&styled(&list(most+most/20,&object(pairs)))),"{pairs}");
        }
        // The largest sheet of ordinary cells.
        let largest = (0..CELLS).map(|cell| format!(r#"[{},{},{{"v":{},"s":{{"b":1,"i":1}}}}]"#,cell/10,cell%10,cell/10)).collect::<Vec<_>>().join(",");
        assert!(accepted(&cells(&format!("[{largest}]"))));
        // The blanks that the database writes do not count.
        assert_eq!(Length::of(br#"{"a": [1, 2]}"#).work(),Length::of(br#"{"a":[1,2]}"#).work());
        // Brackets in a text are no lists.
        assert_eq!(Length::of(br#"{"a":"[{\"[","b":[1,2]}"#).parts,5+2+2+2);
        // An edit counts with the whole workbook.
        let text = styled(&list(1_000_000,r#"{"a":1},"#));
        let edit = |text: &str, entry: &str| {
            let delta = format!(r#"{{"cells":[{{"sheet":"x","entries":[{entry}]}}]}}"#);
            let mut book = Book::stored(text.as_bytes()).unwrap();
            let before = book.length().ok().unwrap().work();
            assert!(book.edit(Delta::stored(delta.as_bytes()).unwrap()).is_ok());
            book.fits(0,|| Ok(before)).is_ok()
        };
        let more = format!(r#"[1,0,{{"s":{{"x":{}}}}}]"#,list(600_000,r#"{"a":1},"#));
        assert!(!edit(&text,&more) && edit(&text,r#"[1,0,{"v":1}]"#));
        // One that was stored before there was a limit can become smaller, and a whole save can replace it with a smaller one.
        assert!(!edit(&dense,r#"[1,0,{"v":1}]"#) && edit(&dense,r#"[0,0,{"v":1}]"#));
        let work = Length::of(dense.as_bytes()).work();
        assert!(Book::accept_up_to(dense.as_bytes(),work).is_ok() && Book::accept_up_to(dense.as_bytes(),work-1).is_err());
    }

    #[test]
    fn refuses_edits_that_break_a_rule() {
        let text = cells("[]");
        for broken in [r#"{"cells":[{"sheet":"z","entries":[[0,0,{}]]}]}"#, r#"{"cells":[{"sheet":"x","entries":[]}]}"#,
            r#"{"cells":[{"sheet":"x","entries":[[0,0,{}],[0,0,null]]}]}"#, r#"{"cells":[{"sheet":"x","entries":[[1048576,0,{}]]}]}"#,
            r#"{"cells":[{"sheet":"x","entries":[[0,0,{}]]},{"sheet":"x","entries":[[1,0,{}]]}]}"#, r#"{"cells":[["x",[[0,0,{}]]]]}"#,
            r#"{"cells":[],"sheets":[]}"#, r#"{"cells":[],"activeSheet":"z"}"#, r#"{"cells":[],"more":1}"#, r#"[]"#,
            r#"{"cells":[{"sheet":"x","entries":[[0,0,{"v":{}}]]}]}"#] {
            assert!(edited(&text,&[broken]).is_err(),"{broken}");
        }
        let many = |count: usize| format!(r#"{{"cells":[{{"sheet":"x","entries":[{}]}}]}}"#,
            (0..count).map(|row| format!(r#"[{row},0,{{"v":1}}]"#)).collect::<Vec<_>>().join(","));
        assert!(edited(&text,&[&many(MAX_CELL_EDITS)]).is_ok() && edited(&text,&[&many(MAX_CELL_EDITS+1)]).is_err());
    }

    #[test]
    fn joined_edits_hold_only_the_last_content_of_each_cell() {
        let joined = |deltas: &[&str]| join(deltas.iter().map(|delta| Delta::stored(delta.as_bytes())))
            .map(|text| serde_json::from_str::<Value>(&text).unwrap());
        assert_eq!(joined(&[r#"{"cells":[{"sheet":"x","entries":[[0,0,{"v":"first"}],[1,0,{"v":"kept"}]]}]}"#,
            r#"{"cells":[{"sheet":"x","entries":[[0,0,{"v":"second"}]]}]}"#,
            r#"{"cells":[{"sheet":"y","entries":[[0,0,{"v":1}]]},{"sheet":"x","entries":[[0,0,null]]}]}"#]),
            Some(json!({"cells":[{"sheet":"x","entries":[[0,0,null],[1,0,{"v":"kept"}]]},{"sheet":"y","entries":[[0,0,{"v":1}]]}]})));
        assert_eq!(joined(&[r#"{"cells":[{"sheet":"x","entries":[[0,0,null]]}]}"#,r#"{"cells":[],"title":"Other"}"#]),None);
    }

    #[test]
    fn the_preview_shows_the_first_cells() {
        let text = cells(r#"[[0,0,{"f":"A2","v":7}],[0,1,{"v":"a long text that does not fit"}],[2,3,{"v":false}],[3,0,{"v":1}],[1,1,{"v":null}]]"#);
        assert_eq!(Book::accept(text.as_bytes()).ok().unwrap().preview(),json!([["=A2","a long text that does no","",""],["","","",""],["","","","false"]]));
        assert_eq!(Book::accept(cells("[]").as_bytes()).ok().unwrap().preview(),json!([]));
    }
}
