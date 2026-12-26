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

// Keep confirmations on the next queued input, including across reads,
// waits and a reviewed pause. Carry them through form edits, then stop at
// the next action. A fresh plan never inherits the old plan's conditions.
pub(super) fn pending_edits(steps: &VecDeque<V>) -> Option<&V> {
    steps
        .iter()
        .find(|s| s["kind"].as_str().is_some_and(input))?
        .get("verify_fields")
}

pub(super) fn carry_edits(steps: &mut VecDeque<V>, step: &V, result: &V) {
    if result["edited"].is_null()
        && (!step["verify_fields"].is_array()
            || (result["alreadySet"] != true
                && !matches!(step["kind"].as_str(), Some("fill" | "type" | "choose"))))
    {
        return;
    }
    let Some(next) = steps
        .iter_mut()
        .skip(1)
        .find(|s| s["kind"].as_str().is_some_and(input))
    else {
        return;
    };
    let mut fields = step["verify_fields"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if result["edited"].is_u64() && !fields.contains(&result["edited"]) {
        fields.push(result["edited"].clone());
    }
    next["verify_fields"] = V::Array(fields);
}

impl View {
    // Parent indexes always decrease in the ordered index. Keep that
    // invariant explicit when following references on partial views.
    fn ancestors(&self, reference: u64) -> impl Iterator<Item = &V> {
        std::iter::successors(self.positions.get(&reference).copied(), |&pos| {
            let parent = self.rows[pos]["parent"].as_u64()?;
            self.positions
                .get(&parent)
                .copied()
                .filter(|&next| next < pos)
        })
        .map(|pos| &self.rows[pos])
    }

    fn item(&self, reference: u64) -> Option<&V> {
        self.ancestors(reference)
            .find(|n| matches!(n["role"].as_str(), Some("row" | "article" | "listitem")))
    }

    pub(super) fn related(&self, reference: u64, updated: u64) -> bool {
        let root = self.item(reference).map_or(reference, id);
        self.ancestors(updated).any(|n| id(n) == root)
            || self.ancestors(root).any(|n| id(n) == updated)
    }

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
