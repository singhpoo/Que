//! A declaration describes a single click's immediate result. Check the
//! complete change before allowing the next step. Never retry a click.
use super::*;

pub(super) fn attach(previous: Option<&mut V>, args: &[V]) -> Result<()> {
    let click = previous
        .filter(|s| s["kind"] == "click" && !s["ref"].is_null())
        .ok_or("expect-ui must follow a click on a reference or name")?;
    let [role, name, states @ ..] = args else {
        return Err("expect-ui needs a role and name".into());
    };
    if role.as_str().is_none_or(|r| r.trim().is_empty()) || text(name).trim().is_empty() {
        return Err("expect-ui needs a nonempty role and name".into());
    }
    let states = match states {
        [flags @ .., key, ms] if key == "wait" => {
            if !click["ui_wait"].is_null() {
                return Err("specify one wait per click".into());
            }
            click["ui_wait"] = json!(
                ms.as_u64()
                    .filter(|&n| n <= 10_000)
                    .ok_or("expect-ui wait needs 0..10000 ms")?
            );
            flags
        }
        _ => states,
    };
    let mut row = json!({"role":role,"name":text(name)});
    for state in states {
        let (key, value) = match state.as_str() {
            Some("enabled") => ("disabled", false),
            Some("disabled") => ("disabled", true),
            Some("checked") => ("checked", true),
            Some("unchecked") => ("checked", false),
            Some("pressed") => ("pressed", true),
            Some("unpressed") => ("pressed", false),
            Some("selected") => ("selected", true),
            Some("unselected") => ("selected", false),
            _ => return Err("invalid expect-ui state".into()),
        };
        if row.get(key).is_some() {
            return Err("duplicate expect-ui state".into());
        }
        row[key] = json!(value);
    }
    if click["expected_ui"].is_null() {
        click["expected_ui"] = json!([]);
    }
    let specs = click["expected_ui"].as_array_mut().unwrap();
    if specs
        .iter()
        .any(|s| s["role"] == row["role"] && s["name"] == row["name"])
    {
        return Err("duplicate expect-ui target".into());
    }
    specs.push(row);
    Ok(())
}

// Wait only for the first interactive change. Never wait past an unexpected
// transition hoping that the requested controls eventually replace it.
pub(super) async fn wait(
    c: &mut Pipe,
    tabs: &mut Tabs,
    key: u64,
    result: &mut V,
    lines: &mut Transcript,
    ms: u64,
) -> Result<()> {
    let start = Instant::now();
    while result["reason"].is_null() {
        let left = Duration::from_millis(ms).saturating_sub(start.elapsed());
        if left.is_zero() {
            break;
        }
        let mut next = send(
            c,
            tabs,
            key,
            json!({"op":"observe",
            "wait":left.as_micros().div_ceil(1000).min(100)}),
        )
        .await?;
        remember(&mut tabs.get_mut(&key).unwrap().view, result);
        lines.record(result);
        next["dispatched"] = json!(true);
        *result = next;
    }
    Ok(())
}

fn state_matches(node: &V, spec: &V) -> bool {
    ["disabled", "checked", "pressed", "selected"]
        .iter()
        .all(|&key| {
            let Some(want) = spec[key].as_bool() else {
                return true;
            };
            let actual = match &node[key] {
                V::Null if key == "disabled" => false,
                V::Bool(b) => *b,
                V::String(s) if s == "true" || s == "false" => s == "true",
                _ => return false,
            };
            want == actual
        })
}

pub(super) fn check(
    specs: &V,
    trigger: Option<&V>,
    previous_focus: Option<&V>,
    tab: &Tab,
    change: &V,
) -> std::result::Result<(), V> {
    let view = &tab.view;
    if tab.frame.is_some()
        || view.viewport
        || view.brief.is_some()
        || !view.folded.is_empty()
        || change["nodes"].is_array()
        || change["refresh"].is_string()
    {
        return Err(json!({"reason":"full_main_view_required"}));
    }
    let Some(changed) = change["upsert"]
        .as_array()
        .filter(|_| change["reason"] == "new_ui")
    else {
        return Err(json!({"reason":"no_new_ui"}));
    };
    let mut allowed = HashSet::new();
    for spec in specs.as_array().unwrap() {
        let mut matches = view
            .rows
            .iter()
            .filter(|n| n["role"] == spec["role"] && n["name"] == spec["name"]);
        let Some(row) = matches.next() else {
            return Err(json!({"reason":"missing","expected":spec}));
        };
        if matches.next().is_some() {
            return Err(json!({"reason":"ambiguous","expected":spec}));
        }
        if !changed.iter().any(|n| id(n) == id(row)) || !state_matches(row, spec) {
            return Err(json!({"reason":"unexpected_state","expected":spec,"id":id(row)}));
        }
        allowed.insert(id(row));
    }
    for row in changed.iter().filter(|row| actionable(row)) {
        // A role/name declaration cannot verify choices in a browser picker.
        if row["menuOpen"] == true
            || matches!(
                row["role"].as_str(),
                Some("dialog" | "alertdialog" | "alert" | "frame")
            )
        {
            return Err(json!({"reason":"review_required","id":id(row)}));
        }
        if allowed.contains(&id(row)) {
            continue;
        }
        // A previously focused control can lose focus without otherwise
        // changing. Never exempt a relabel, state change or new focus target.
        if let Some(old) = previous_focus.filter(|old| id(old) == id(row)) {
            let mut stable = old.clone();
            stable.as_object_mut().unwrap().remove("focus");
            if stable == *row {
                continue;
            }
        }
        // Receiving focus is a routine effect of the original click.
        if let Some(before) = trigger.filter(|old| id(old) == id(row)) {
            let mut stable = before.clone();
            if row["focus"] == true {
                stable["focus"] = json!(true);
            }
            if stable == *row {
                continue;
            }
        }
        return Err(json!({"reason":"unexpected_control","id":id(row)}));
    }
    Ok(())
}
