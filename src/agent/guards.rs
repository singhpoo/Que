//! Bind the visible facts behind a result action before an earlier step can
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

    // A table row always owns its actions. Outside tables, use the
    // innermost semantic result. A sibling card is independent.
    fn item(&self, reference: u64) -> Option<&V> {
        let mut offer = None;
        for n in self.ancestors(reference) {
            match n["role"].as_str() {
                Some("row") => return Some(n),
                Some("article" | "listitem") if offer.is_none() => offer = Some(n),
                _ => {}
            }
        }
        offer
    }

    pub(super) fn related_update(&self, reference: u64, changed: &[V]) -> bool {
        // For a note, a non-action (e.g. a timespan) can be part of the
        // same compact offer as the action. Resolve its owner once.
        let root = self.owner(reference).map_or(reference, id);
        changed.iter().any(|update| {
            let updated = id(update);
            self.ancestors(updated).any(|n| id(n) == root)
                || self.ancestors(root).any(|n| id(n) == updated)
        })
    }

    fn subtree(&self, root: u64) -> impl Iterator<Item = &V> {
        let mut members = HashSet::new();
        let start = self
            .positions
            .get(&root)
            .copied()
            .unwrap_or(self.rows.len());
        self.rows[start..].iter().take_while(move |n| {
            if id(n) != root && !n["parent"].as_u64().is_some_and(|p| members.contains(&p)) {
                return false;
            }
            members.insert(id(n));
            true
        })
    }

    fn owner(&self, reference: u64) -> Option<&V> {
        if let Some(item) = self.item(reference) {
            return Some(item);
        }
        // Some applications use just a named group around one action,
        // a heading and its facts. Avoid treating a whole page or form
        // as one offer. No guesses based on button names or currencies.
        let group = self.ancestors(reference).find(|n| {
            (id(n) != reference || n["action"] == true)
                && matches!(n["role"].as_str(), Some("region" | "group" | "text"))
                && n["name"].as_str().is_some_and(|s| !s.is_empty())
        })?;
        let mut heading = false;
        let mut actions = 0;
        let mut member = false;
        for (i, n) in self.subtree(id(group)).enumerate() {
            actions += usize::from(n["action"] == true);
            if i >= 32
                || actions > 1
                || matches!(
                    n["role"].as_str(),
                    Some("row" | "listitem" | "article" | "form" | "table" | "frame")
                )
            {
                return None;
            }
            member |= id(n) == reference;
            heading |= n["role"] == "heading";
        }
        (heading && member && actions == 1).then_some(group)
    }

    pub(crate) fn action_context(&self, reference: u64) -> Option<Context> {
        let root = id(self.owner(reference)?);
        Some(Context::capture(self, root))
    }
}

// Never include focus or form values. Compare identity and order as well
// as the visible facts behind a choice. Store each container only once
// per proposed plan, even if many actions refer to it.
const FACTS: [&str; 9] = [
    "id", "parent", "role", "name", "text", "disabled", "selected", "checked", "pressed",
];

pub(crate) struct Context {
    root: u64,
    scope: u64,
    document: u64,
    revision: u64,
    rows: Vec<[V; FACTS.len()]>,
}

impl Context {
    fn capture(view: &View, root: u64) -> Self {
        Self {
            root,
            scope: view.context,
            document: view.doc,
            revision: view.rev,
            rows: view
                .subtree(root)
                .map(|n| FACTS.map(|key| n[key].clone()))
                .collect(),
        }
    }

    pub(crate) fn matches(&self, view: &View) -> bool {
        if self.scope != view.context || self.document != view.doc {
            return false;
        }
        if self.revision == view.rev {
            return true;
        }
        let mut rows = view.subtree(self.root);
        for saved in &self.rows {
            let Some(current) = rows.next() else {
                return false;
            };
            if FACTS.iter().zip(saved).any(|(k, v)| current[*k] != *v) {
                return false;
            }
        }
        rows.next().is_none()
    }
}

#[derive(Default)]
pub(super) struct Bindings(HashMap<u64, Context>);

impl Bindings {
    pub(super) fn bind(&mut self, view: &View, steps: &mut VecDeque<V>) {
        if !view.initialized {
            return;
        }
        let start = usize::from(steps.front().is_some_and(|s| s["kind"] == "replan"));
        for (index, step) in steps.iter_mut().skip(start).enumerate() {
            if !matches!(
                step["kind"].as_str(),
                Some("click" | "dblclick" | "rightclick")
            ) || step["ref"].is_null()
                || step.get("guard").is_some()
            {
                continue;
            }
            let mut target = step.clone();
            if resolve(view, &mut target).is_ok()
                && let Some(reference) = target["ref"].as_u64()
                && let Some(item) = view.owner(reference)
            {
                let root = id(item);
                self.0
                    .entry(root)
                    .or_insert_with(|| Context::capture(view, root));
                step["guard"] = json!({"target":reference, "container":root, "role":item["role"],
                    "partial":index>0 && (view.viewport || view.brief.is_some())});
            }
        }
    }

    pub(super) fn changed(&self, view: &View, step: &V, guard: &V) -> bool {
        let Some(root) = guard["container"].as_u64() else {
            return false;
        };
        let Some(reference) = step["ref"].as_u64() else {
            return true;
        };
        // A disappeared reference belongs to the normal stale-ref path.
        view.positions.contains_key(&reference)
            && (guard["partial"] == true
                || step["ref"] != guard["target"]
                || self.0.get(&root).is_none_or(|ctx| !ctx.matches(view)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer() -> View {
        let rows = vec![
            json!({"id":1, "parent":0, "role":"article","name":"Trip"}),
            json!({"id":2, "parent":1, "role":"text","name":"$214"}),
            json!({"id":3, "parent":1, "role":"button","name":"Pick","action":true}),
            json!({"id":4, "parent":1, "role":"textbox","masked":true,"value":"hidden-editor"}),
            json!({"id":5, "parent":0, "role":"text","name":"Clock"}),
        ];
        View {
            context: 3,
            doc: 1,
            rev: 1,
            positions: rows
                .iter()
                .enumerate()
                .map(|(pos, n)| (id(n), pos))
                .collect(),
            rows,
            initialized: true,
            ..Default::default()
        }
    }

    #[test]
    fn plan_keeps_one_private_copy_per_offer_and_no_editor_values() {
        let view = offer();
        let mut steps: VecDeque<_> = (0..128)
            .map(|_| json!({"kind":"click","ref":"Pick"}))
            .collect();
        let mut bindings = Bindings::default();
        bindings.bind(&view, &mut steps);
        assert_eq!(bindings.0.len(), 1);
        let facts = &bindings.0[&1].rows;
        assert_eq!(facts.len(), 4);
        assert!(
            !serde_json::to_string(facts)
                .unwrap()
                .contains("hidden-editor")
        );
        assert!(
            steps
                .iter()
                .all(|s| s["guard"]["target"] == 3 && !s.to_string().contains("$214"))
        );
        let context = &bindings.0[&1];
        let mut later = view.clone();
        later.context += 1;
        assert!(!context.matches(&later));
        later.context = view.context;
        later.doc += 1;
        assert!(!context.matches(&later));
        later.doc = view.doc;
        later.rev += 1;
        later.rows[4]["name"] = json!("Tick");
        later.rows[3]["value"] = json!("Changed");
        assert!(context.matches(&later));
        later.rows[1]["name"] = json!("$530");
        assert!(!context.matches(&later));
    }

    #[test]
    fn a_replan_is_a_new_decision_even_in_a_partial_view() {
        let mut view = offer();
        view.viewport = true;
        let mut steps = parse("replan;click 3;click 3").unwrap();
        let mut bindings = Bindings::default();
        bindings.bind(&view, &mut steps);
        assert!(!bindings.changed(&view, &steps[1], &steps[1]["guard"]));
        assert!(bindings.changed(&view, &steps[2], &steps[2]["guard"]));
    }
}
