//! A bounded read linked to the immediately preceding click. A matching
//! control that was already present at dispatch cannot satisfy this read.
use super::*;

fn eligible(n: &V, filters: &V) -> bool {
    n["role"] == filters["role"] && (filters["name"].is_null() || n["name"] == filters["name"])
}

fn validate(view: &View, step: &V) -> std::result::Result<(), &'static str> {
    if !view.initialized || view.viewport || view.brief.is_some() || !view.folded.is_empty() {
        return Err("partial_view");
    }
    if let Some(scope) = step["filters"]["within"].as_u64()
        && !view.positions.contains_key(&scope)
    {
        return Err("stale_ref");
    }
    Ok(())
}

pub(super) fn bind(view: &View, step: &mut V) -> std::result::Result<(), &'static str> {
    validate(view, step)?;
    // Include matches outside the panel, so moving an existing option into
    // the panel cannot make it fresh. Do not cap the baseline at 20 hits.
    let existing: Vec<_> = view
        .rows
        .iter()
        .filter(|n| eligible(n, &step["filters"]))
        .map(id)
        .collect();
    step["before"] = json!(existing);
    step["document"] = json!(view.doc);
    Ok(())
}

fn within(view: &View, n: &V, scope: u64) -> bool {
    let mut parent = n["parent"].as_u64();
    while let Some(key) = parent {
        if key == scope {
            return true;
        }
        let Some(&i) = view.positions.get(&key) else {
            break;
        };
        parent = view.rows[i]["parent"].as_u64();
    }
    false
}

// Use the same verified rows for a synchronous change, a delayed change
// and a resumed read. No extra page evaluation can consume a later change.
pub(super) fn answer(view: &View, step: &V) -> std::result::Result<Option<V>, &'static str> {
    if step["document"] != view.doc {
        return Err("navigation");
    }
    validate(view, step)?;
    let existing: HashSet<_> = step["before"]
        .as_array()
        .ok_or("state_changed")?
        .iter()
        .filter_map(V::as_u64)
        .collect();
    let filters = &step["filters"];
    let mut hits = vec![];
    let mut count = 0;
    for n in &view.rows {
        if !eligible(n, filters)
            || existing.contains(&id(n))
            || filters["within"]
                .as_u64()
                .is_some_and(|scope| !within(view, n, scope))
        {
            continue;
        }
        if count < 20 {
            hits.push(json!({"id":id(n),"name":n["name"],"role":n["role"]}));
        }
        count += 1;
    }
    Ok((count > 0).then(|| json!({"count":count,"hits":hits})))
}

pub(super) fn candidate(tab: &Tab, step: &V, query: &V) -> Option<V> {
    let v = &tab.view;
    if tab.frame.is_some()
        || !step["before"].as_array()?.is_empty()
        || step["filters"]["role"] != "status"
        || !step["filters"]["name"].is_string()
        || query["count"] != 1
    {
        return None;
    }
    let mut outcomes = v.rows.iter().filter(|n| {
        matches!(
            n["role"].as_str(),
            Some("status" | "dialog" | "alert" | "alertdialog")
        )
    });
    let status = outcomes.next()?;
    if outcomes.next().is_some()
        || status["id"] != query["hits"][0]["id"]
        || status["masked"] == true
        || status["text"].is_string()
        || !status["name"]
            .as_str()
            .is_some_and(|name| !name.is_empty() && name.chars().count() < 1200)
    {
        return None;
    }
    Some(json!({"document":v.doc,"revision":v.rev,"id":id(status)}))
}

pub(super) async fn wait(
    c: &mut Pipe,
    tabs: &mut Tabs,
    key: u64,
    step: &V,
    lines: &mut Transcript,
) -> Result<V> {
    let budget = Duration::from_millis(step["ms"].as_u64().ok_or("missing timeout")?);
    let start = Instant::now();
    let mut delta = json!({});
    loop {
        if delta["reason"].is_string() && delta["reason"] != "new_ui" {
            return Ok(delta);
        }
        match answer(&tabs[&key].view, step) {
            Ok(Some(hit)) => {
                delta["query"] = hit;
                return Ok(delta);
            }
            Err(reason) if delta["reason"].is_null() => {
                delta["reason"] = json!(reason);
                return Ok(delta);
            }
            _ => {}
        }
        if delta["reason"].is_string() {
            return Ok(delta);
        }
        let left = budget.saturating_sub(start.elapsed());
        if left.is_zero() {
            delta["reason"] = json!("effect_timeout");
            return Ok(delta);
        }
        lines.record(&delta);
        // The existing renderer probe wakes at the first semantic change,
        // including property-only edits. Keep a single absolute deadline.
        let ms = left.as_micros().div_ceil(1000) as u64;
        delta = send(
            c,
            tabs,
            key,
            json!({"op":"query","step":{
                "kind":"wait","condition":"time","first_change":true,"ms":ms
            }}),
        )
        .await?;
    }
}
