//! Optional text representation of adjacent, unadorned table cells.
//! Structured observations, individual refs and updates stay unchanged.
use super::*;
use std::fmt::Write;

fn plain(node: &V) -> bool {
    // New state, actions, focus, visible copy and masking must always fall
    // back to normal rendering. Do not depend on a list of known flags.
    node.as_object().is_some_and(|obj| {
        obj.len() == 4
            && node["id"].is_u64()
            && node["parent"].is_u64()
            && node["name"].is_string()
            && node["role"].is_string()
    })
}

// The caller has already rendered the row prefix. Append one JSON object
// keyed by the real refs. Never derive ids from position or worker count.
pub(super) fn append(line: &mut String, nodes: &[V]) -> usize {
    let [row, first, ..] = nodes else {
        return 0;
    };
    if row["role"] != "row" || row["name"] != "" || !plain(row) {
        return 0;
    }
    let prefix = match first["role"].as_str() {
        Some("cell") => " cells={",
        Some("header") => " headers={",
        _ => return 0,
    };
    let mut last = 0;
    let mut size = 0;
    let mut count = 0;
    // Preserve visible order even for readers that sort integer-like keys.
    // Limit line length and leave an irregular suffix on ordinary lines.
    for cell in nodes[1..].iter().take(32) {
        if cell["parent"] != row["id"] || cell["role"] != first["role"] || !plain(cell) {
            break;
        }
        let current = id(cell);
        size += cell["name"].as_str().unwrap().len();
        if current <= last || size > 4096 {
            break;
        }
        last = current;
        count += 1;
    }
    if count < 3 {
        return 0;
    }
    line.push_str(prefix);
    for (i, cell) in nodes[1..=count].iter().enumerate() {
        if i > 0 {
            line.push(',');
        }
        write!(line, "\"{}\":{}", id(cell), cell["name"]).unwrap();
    }
    line.push('}');
    count
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nodes() -> Vec<V> {
        let mut nodes = vec![json!({"role":"row","parent":1,"id":4,"name":""})];
        for (i, s) in ["red", "two\nDONE", "say \"yes\"", "end"]
            .iter()
            .enumerate()
        {
            nodes.push(json!({"id":11+3*i,"role":"cell","name":s,"parent":4}));
        }
        nodes
    }

    #[test]
    fn every_key_and_label_round_trips_on_one_line() {
        let cells = nodes();
        let mut text = String::new();
        assert_eq!(append(&mut text, &cells), 4);
        assert_eq!(text.lines().count(), 1);
        let map: V = serde_json::from_str(text.strip_prefix(" cells=").unwrap()).unwrap();
        for cell in &cells[1..] {
            assert_eq!(map[id(cell).to_string()], cell["name"]);
        }
    }

    #[test]
    fn preserve_irregular_and_interactive_cells() {
        for (key, value) in [
            ("name", V::Null),
            ("id", json!(8)),
            ("parent", json!(3)),
            ("role", json!("header")),
            ("focus", json!(true)),
            ("checked", json!(false)),
            ("action", json!(true)),
            ("future_state", json!(1)),
        ] {
            let mut cells = nodes();
            cells[2][key] = value;
            let mut line = String::from("4@1 row");
            assert_eq!(append(&mut line, &cells), 0);
            assert_eq!(line, "4@1 row");
        }
        let mut cells = nodes();
        cells[4]["action"] = json!(true);
        let mut line = String::new();
        assert_eq!(append(&mut line, &cells), 3);
        assert!(!line.contains("end"));
        cells[0]["name"] = json!("Group");
        assert_eq!(append(&mut String::new(), &cells), 0);
    }

    #[test]
    fn leave_updates_and_partial_views_untouched() {
        for packet in [
            json!({"upsert":nodes()}),
            json!({"nodes":nodes(),"viewport":true}),
            json!({"nodes":nodes(),"brief":{"shown":5}}),
            json!({"nodes":nodes(),"outline":true}),
        ] {
            assert_eq!(
                compact(
                    &packet,
                    TextFormat {
                        tables: true,
                        results: false
                    }
                ),
                compact(&packet, TextFormat::default())
            );
        }
    }
}
