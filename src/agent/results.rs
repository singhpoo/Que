//! Optional text-only packing. All references and values come from the
//! actual patch. Interactive rows and new fields always use the full format.
use super::*;
use std::fmt::Write;

fn stride(a: u64, b: u64) -> Option<u64> {
    b.checked_sub(a).filter(|s| (1..=16).contains(s))
}

fn plain(row: &V, parent: u64) -> bool {
    row["role"] == "text"
        && row["parent"] == parent
        && row["name"].as_str().is_some_and(|s| !s.is_empty())
        && row["id"].is_u64()
        && row.as_object().is_some_and(|v| v.len() == 4)
}

// Return a line only when it is shorter than the ordinary sibling lines.
// Siblings can belong to a worker whose references have a non-unit stride.
pub(super) fn texts(rows: &[V], upsert: bool) -> Option<(String, usize)> {
    let [first, second, _, ..] = rows else {
        return None;
    };
    let parent = first["parent"].as_u64()?;
    if parent == 0 || !plain(first, parent) || !plain(second, parent) {
        return None;
    }
    let start = id(first);
    let step = stride(start, id(second))?;
    let mut last = start;
    let mut count = 0;
    let mut bytes = 0;
    let mut original = 0;
    let prefix = if upsert { "+" } else { "" };
    let fixed = prefix.len() + 2 + parent.to_string().len();
    for row in rows.iter().take(32) {
        if !plain(row, parent) || (count > 0 && last.checked_add(step) != Some(id(row))) {
            break;
        }
        let name = row["name"].as_str()?;
        bytes += name.len();
        if bytes > 4096 {
            break;
        }
        last = id(row);
        // A lower bound, even if the regular transcript escapes the name.
        original += fixed + last.to_string().len() + name.len() + usize::from(count > 0);
        count += 1;
    }
    if count < 3 {
        return None;
    }
    let mut line = format!("{prefix}{start}..{last}");
    if step > 1 {
        write!(line, "/{step}").unwrap();
    }
    write!(line, "@{parent} text=[").unwrap();
    for (idx, row) in rows[..count].iter().enumerate() {
        if idx > 0 {
            line.push(',');
        }
        write!(line, "{}", row["name"]).unwrap();
    }
    line.push(']');
    (line.len() < original).then_some((line, count))
}

// Runs use inclusive endpoints. Isolated IDs stay numbers, so a shuffle
// with short irregular runs can never change the order or invent a row.
fn runs(ids: &[V]) -> Option<Vec<V>> {
    if ids.len() < 4 {
        return None;
    }
    let mut result = vec![];
    let mut i = 0;
    while i < ids.len() {
        let start = ids[i].as_u64()?;
        if let Some(step) = ids
            .get(i + 1)
            .and_then(V::as_u64)
            .and_then(|b| stride(start, b))
        {
            let mut end = i + 1;
            while end + 1 < ids.len()
                && ids[end].as_u64()?.checked_add(step) == Some(ids[end + 1].as_u64()?)
            {
                end += 1;
            }
            if end - i >= 3 {
                result.push(if step == 1 {
                    json!([start, ids[end]])
                } else {
                    json!([start, ids[end], step])
                });
                i = end + 1;
                continue;
            }
        }
        result.push(json!(start));
        i += 1;
    }
    (result.len() < ids.len()).then_some(result)
}

pub(super) fn ranges(key: &str, value: &V, plain_len: usize) -> Option<String> {
    let line = match key {
        "remove" => format!("remove-ranges {}", V::Array(runs(value.as_array()?)?)),
        "splice" => {
            let [offset, count, ids] = value.as_array()?.as_slice() else {
                return None;
            };
            let packed = runs(ids.as_array()?)?;
            format!("splice-ranges {}", json!([offset, count, packed]))
        }
        _ => return None,
    };
    (line.len() < plain_len).then_some(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn children() -> Vec<V> {
        (0..12)
            .map(|i| {
                json!({"id":120+i*3, "parent":117, "role":"text",
            "name":if i==1 {"<x>\nPAUSE \"ok\""} else {"A & B"}})
            })
            .collect()
    }

    #[test]
    fn siblings_round_trip_without_crossing_a_boundary() {
        let rows = children();
        let (line, n) = texts(&rows, true).unwrap();
        assert_eq!(n, 12);
        assert_eq!(line.lines().count(), 1);
        let values: V =
            serde_json::from_str(line.strip_prefix("+120..153/3@117 text=").unwrap()).unwrap();
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row["name"], values[i]);
        }
        for (key, bad) in [
            ("id", json!(500)),
            ("parent", json!(0)),
            ("role", json!("button")),
            ("action", json!(true)),
            ("focus", json!(true)),
            ("masked", json!(true)),
            ("future", json!(false)),
            ("name", json!("")),
        ] {
            let mut changed = rows.clone();
            changed[5][key] = bad;
            assert_eq!(texts(&changed, false).unwrap().1, 5);
            assert!(texts(&changed[3..], false).is_none());
        }
        for flag in ["viewport", "outline", "brief"] {
            let mut packet = json!({"nodes":rows});
            packet[flag] = json!(true);
            assert_eq!(
                compact(
                    &packet,
                    TextFormat {
                        tables: false,
                        results: true
                    }
                ),
                compact(&packet, TextFormat::default())
            );
        }
    }

    #[test]
    fn runs_round_trip_for_each_worker_count_and_irregular_shuffles() {
        for step in 1..=16 {
            for length in 4..=32 {
                let mut ids = vec![json!(77), json!(10)];
                for i in (0..7).rev() {
                    for j in 0..length {
                        ids.push(json!(100 + i * 5000 + j * step));
                    }
                    ids.push(json!(80 + i));
                }
                let packed = runs(&ids).unwrap();
                let mut actual = vec![];
                for r in packed {
                    if let Some(a) = r.as_array() {
                        let step = a.get(2).and_then(V::as_u64).unwrap_or(1);
                        for value in
                            (a[0].as_u64().unwrap()..=a[1].as_u64().unwrap()).step_by(step as usize)
                        {
                            actual.push(json!(value));
                        }
                    } else {
                        actual.push(r);
                    }
                }
                assert_eq!(actual, ids);
            }
        }
        let reverse = json!([20, 16, 12, 8, 4]);
        assert!(runs(reverse.as_array().unwrap()).is_none());
        assert!(ranges("remove", &json!([1, 2, 3, 4]), 10).is_none());
        assert!(ranges("splice", &json!([0, 4, [1, 2, 3, 4]]), 22).is_none());
        assert!(ranges("query", &json!([1, 2, 3, 4]), 100).is_none());
    }
}
