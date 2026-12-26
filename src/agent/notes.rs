//! Explicit, worker-local observations. Keys never enter the renderer, and
//! recalling a note never reintroduces a reference into the live index.
use super::*;

const MAX_ITEMS: usize = 8;
const MAX_NOTES: usize = 32;
const MAX_NOTE_BYTES: usize = 8 * 1024;
const MAX_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub(super) struct Notes {
    // Insertion order makes an itinerary reproducible across history moves.
    entries: Vec<(V, usize)>,
    bytes: usize,
}

fn valid(key: &V) -> bool {
    key.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 64
            && s.trim() == s
            && s != "*"
            && !s.chars().any(char::is_control)
    })
}

pub(super) fn command(k: &str, args: &[V]) -> Result<V> {
    if k == "notes" {
        if !args.is_empty() {
            return Err("use notes to list keys or recall KEY to read a note".into());
        }
        return Ok(json!({"kind":k}));
    }
    if k == "remember" {
        let [key, refs @ ..] = args else {
            return Err("expected remember KEY REF ...".into());
        };
        if !valid(key) {
            return Err("invalid note key".into());
        }
        if !(1..=MAX_ITEMS).contains(&refs.len())
            || refs
                .iter()
                .enumerate()
                .any(|(i, r)| !r.as_u64().is_some_and(|id| id > 0) || refs[..i].contains(r))
        {
            return Err("remember requires 1..8 distinct numeric references".into());
        }
        return Ok(json!({"kind":k, "key":key, "refs":refs}));
    }
    if k == "forget" {
        if args.is_empty() {
            return Err("use forget KEY or forget *".into());
        }
        if args.len() == 1 && args[0] == "*" {
            return Ok(json!({"kind":k, "keys":[]}));
        }
    }
    if args.len() > MAX_NOTES
        || args
            .iter()
            .enumerate()
            .any(|(i, key)| !valid(key) || args[..i].contains(key))
    {
        return Err("expected up to 32 distinct note keys".into());
    }
    Ok(json!({"kind":k, "keys":args}))
}

// A structural delta may have removed the parent chain. Only a simple
// update entirely outside the selected items is safe to ignore here.
fn source_changed(view: &View, refs: &[V], delta: &V) -> bool {
    if delta["refresh"].is_string() {
        return true;
    }
    if delta["from"] == delta["revision"] {
        return false;
    }
    if ["remove", "splice", "nodes", "brief"]
        .iter()
        .any(|k| !delta[*k].is_null())
    {
        return true;
    }
    let Some(changed) = delta["upsert"].as_array() else {
        return true;
    };
    refs.iter()
        .any(|r| view.related_update(r.as_u64().unwrap(), changed))
}

impl Notes {
    fn get(&self, key: &V) -> Option<&V> {
        self.entries
            .iter()
            .find(|(n, _)| n["key"] == *key)
            .map(|(n, _)| n)
    }

    pub(super) fn local(&mut self, step: &V) -> V {
        // This index carries no note contents or references. It can be read
        // across navigation or during a pause without contacting a page.
        if step["kind"] == "notes" {
            let keys: Vec<_> = self.entries.iter().map(|(note, _)| &note["key"]).collect();
            return json!({"keys":keys,"bytes":self.bytes});
        }
        let keys = step["keys"].as_array().unwrap();
        let missing: Vec<_> = keys.iter().filter(|key| self.get(key).is_none()).collect();
        let mut answer = if step["kind"] == "recall" {
            let notes = if keys.is_empty() {
                self.entries
                    .iter()
                    .map(|(note, _)| note)
                    .collect::<Vec<_>>()
            } else {
                keys.iter().filter_map(|key| self.get(key)).collect()
            };
            json!({"notes":notes})
        } else {
            let before = self.entries.len();
            if missing.is_empty() {
                self.entries.retain(|(note, bytes)| {
                    if keys.is_empty() || keys.contains(&note["key"]) {
                        self.bytes -= bytes;
                        return false;
                    }
                    true
                });
            }
            json!({"forgotten":before-self.entries.len()})
        };
        if !missing.is_empty() {
            answer["missing"] = json!(missing);
        }
        answer
    }

    fn insert(&mut self, note: V) -> std::result::Result<(), &'static str> {
        if self.get(&note["key"]).is_some() {
            return Err("note_exists");
        }
        let bytes = note.to_string().len();
        if bytes > MAX_NOTE_BYTES {
            return Err("note_too_large");
        }
        if self.entries.len() == MAX_NOTES || self.bytes + bytes > MAX_BYTES {
            return Err("notes_full");
        }
        self.bytes += bytes;
        self.entries.push((note, bytes));
        Ok(())
    }

    // Consume the raw query even on a pause. Only a fully validated write
    // can return a receipt. A ticker outside the observed items is harmless.
    pub(super) fn capture(&mut self, step: &V, tab: &Tab, key: u64, result: &mut V) {
        let items = result["query"].take();
        if !result["reason"].is_null() {
            return;
        }
        let refs = step["refs"].as_array().unwrap();
        if source_changed(&tab.view, refs, result) {
            result["reason"] = json!("state_changed");
            return;
        }
        let count = refs.len();
        if !items.as_array().is_some_and(|items| items.len() == count) {
            result["reason"] = json!("observation_unavailable");
            return;
        }
        let mut note = source(tab, key);
        note["key"] = step["key"].clone();
        note["items"] = items;
        match self.insert(note) {
            Ok(()) => result["query"] = json!({"saved":step["key"],"count":count}),
            Err(cause) => result["reason"] = json!(cause),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_requests_cannot_smuggle_an_action_or_clear_accidentally() {
        for src in [
            "remember West 7;click Pay",
            "click Pay;recall",
            "replan;forget *",
            "remember * 1",
            "remember west 1 1",
            "remember cost 0",
            "remember price Price",
            "remember key 1 2 3 4 5 6 7 8 9",
            "forget",
            "forget one *",
            "recall one one",
            "notes *",
            "notes one",
            "notes;click Pay",
            "replan;notes",
        ] {
            assert!(parse(src).is_err(), "{src}");
        }
        let quote = parse(r#"remember "Seattle; click Pay" 17 21"#).unwrap();
        assert_eq!(quote.len(), 1);
        assert_eq!(quote[0]["key"], "Seattle; click Pay");
    }

    #[test]
    fn listing_returns_keys_in_order_and_counts_only_stored_bytes() {
        let mut notes = Notes::default();
        let index = parse("notes").unwrap().pop_front().unwrap();
        let empty = json!({"keys":[],"bytes":0});
        assert_eq!(notes.local(&index), empty);
        let a = json!({"key":"二","items":[{"name":"€4"}]});
        let b = json!({"key":"A;click Pay","items":[{"text":"secret"}]});
        let sizes = [a.to_string().len(), b.to_string().len()];
        notes.insert(a).unwrap();
        notes.insert(b).unwrap();
        assert_eq!(
            notes.local(&index),
            json!({"keys":["二","A;click Pay"],"bytes":sizes[0]+sizes[1]})
        );
        notes.local(&json!({"kind":"forget","keys":["二"]}));
        assert_eq!(
            notes.local(&index),
            json!({"keys":["A;click Pay"],"bytes":sizes[1]})
        );
        notes.local(&json!({"kind":"forget","keys":[]}));
        assert_eq!(notes.local(&index), empty);
    }

    #[test]
    fn limits_and_failed_replacements_do_not_evict_prior_observations() {
        let mut notes = Notes::default();
        for i in 0..MAX_NOTES {
            notes.insert(json!({"key":i.to_string()})).unwrap();
        }
        assert_eq!(
            notes.insert(json!({"key":"0", "text":"replacement"})),
            Err("note_exists")
        );
        assert_eq!(notes.insert(json!({"key":"another"})), Err("notes_full"));
        assert_eq!(notes.get(&json!("0")).unwrap(), &json!({"key":"0"}));
        assert_eq!(
            notes.local(&json!({"kind":"forget","keys":[]}))["forgotten"],
            MAX_NOTES
        );
        assert_eq!(notes.bytes, 0);
        assert_eq!(
            notes.insert(json!({"key":"large","text":"é".repeat(MAX_NOTE_BYTES / 2)})),
            Err("note_too_large")
        );
        for i in 0..8 {
            notes
                .insert(json!({"key":i.to_string(), "text":"z".repeat(7990)}))
                .unwrap();
        }
        assert_eq!(
            notes.insert(json!({"key":"new","text":"z".repeat(7990)})),
            Err("notes_full")
        );
        assert_eq!(
            notes.local(&json!({"kind":"forget","keys":["0"]}))["forgotten"],
            1
        );
        notes
            .insert(json!({"key":"new","text":"z".repeat(7990)}))
            .unwrap();
    }
}
