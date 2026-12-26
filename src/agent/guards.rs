//! Bind the visible facts behind a table action before an earlier step can
//! change them. Never send these private comparison records to the renderer.
use super::*;

pub(super) fn input(kind: &str) -> bool {
    controls::is_input(kind)
        || matches!(
            kind,
            "click"
                | "upload"
                | "hover"
                | "fill"
                | "press"
                | "type"
                | "drag"
                | "wheel"
                | "date"
                | "set"
                | "select"
                | "choose"
        )
}

impl View {
    pub(crate) fn row_context(&self, reference: u64) -> Option<V> {
        let mut pos = *self.positions.get(&reference)?;
        while self.rows[pos]["role"] != "row" {
            let parent = self.rows[pos]["parent"].as_u64()?;
            let index = *self.positions.get(&parent)?;
            if index >= pos {
                return None;
            }
            pos = index;
        }
        // Rows are in preorder. Retain visible labels, identity, order and
        // eligibility, ignoring focus and typed values (including passwords).
        let mut members = HashSet::new();
        let mut facts = vec![];
        for n in &self.rows[pos..] {
            if !members.is_empty() && !members.contains(&n["parent"].as_u64()?) {
                break;
            }
            members.insert(id(n));
            facts.push(json!([
                id(n),
                n["parent"],
                n["role"],
                n["name"],
                n["text"],
                n["disabled"],
                n["selected"],
                n["checked"],
                n["pressed"]
            ]));
        }
        Some(json!([self.doc, reference, facts]))
    }
}

pub(super) fn bind(view: &View, steps: &mut VecDeque<V>) {
    if !view.initialized {
        return;
    }
    for (index, step) in steps.iter_mut().enumerate() {
        if !matches!(
            step["kind"].as_str(),
            Some("click" | "dblclick" | "rightclick")
        ) || step["ref"].is_null()
            || step.get("row_guard").is_some()
        {
            continue;
        }
        let mut target = step.clone();
        if resolve(view, &mut target).is_ok()
            && let Some(reference) = target["ref"].as_u64()
            && let Some(facts) = view.row_context(reference)
        {
            step["row_guard"] = if index > 0 && (view.viewport || view.brief.is_some()) {
                // A partial observation cannot prove an earlier step left
                // this row unchanged. Require an explicit new decision.
                V::Null
            } else {
                facts
            };
        }
    }
}

pub(super) fn row_changed(view: &View, step: &mut V) -> bool {
    let Some(expected) = step.as_object_mut().and_then(|s| s.remove("row_guard")) else {
        return false;
    };
    let Some(reference) = step["ref"].as_u64() else {
        return true;
    };
    // A disappeared reference is handled by the normal stale-ref path.
    view.positions.contains_key(&reference)
        && (expected.is_null() || view.row_context(reference).as_ref() != Some(&expected))
}
