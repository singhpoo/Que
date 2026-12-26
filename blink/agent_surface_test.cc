// Optional spike for Chromium's blink_unittests. No JS, CDP or OS input.
// Measures only renderer-side extraction, never end-to-end interactions.
#include <string>
#include "base/time/time.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/renderer/bindings/core/v8/v8_mutation_observer_init.h"
#include "third_party/blink/renderer/core/dom/document.h"
#include "third_party/blink/renderer/core/dom/element_traversal.h"
#include "third_party/blink/renderer/core/dom/mutation_observer.h"
#include "third_party/blink/renderer/core/dom/mutation_record.h"
#include "third_party/blink/renderer/core/html/html_element.h"
#include "third_party/blink/renderer/core/testing/page_test_base.h"
#include "third_party/blink/renderer/platform/bindings/exception_state.h"
#include "third_party/blink/renderer/platform/wtf/hash_map.h"
#include "third_party/blink/renderer/platform/wtf/hash_set.h"

namespace blink {
namespace {
class SurfaceChanges final : public MutationObserver::Delegate {
 public:
  explicit SurfaceChanges(Document& doc) : doc_(&doc) {}
  ExecutionContext* GetExecutionContext() const override {
    return doc_->GetExecutionContext();
  }
  void Deliver(const MutationRecordVector& records, MutationObserver&) override {
    for (const auto& record : records) {
      Node* node = record->target();
      if (node->IsTextNode())
        node = node->parentElement();
      if (node)
        changed_.insert(node->GetDomNodeId());
    }
  }
  void Trace(Visitor* visitor) const override {
    visitor->Trace(doc_);
    MutationObserver::Delegate::Trace(visitor);
  }
  Member<Document> doc_;
  HashSet<DOMNodeId> changed_;
};

class AgentSurfaceTest : public PageTestBase {};

TEST_F(AgentSurfaceTest, ReadOneChangeWithoutProtocol) {
  std::string html = "<button id=save>Save</button><output id=result>Idle</output>";
  for (int i = 0; i < 1000; ++i)
    html += "<button>Unchanged</button>";
  SetBodyContent(html);
  auto* root = GetDocument().body();
  auto* result = GetElementById("result");
  ASSERT_TRUE(result);
  const auto start = base::TimeTicks::Now();
  HashMap<DOMNodeId, String> snapshot;
  for (Element& el : ElementTraversal::DescendantsOf(*root)) {
    if (el.GetLayoutObject())
      snapshot.Set(el.GetDomNodeId(), el.textContent());
  }
  const auto scan = base::TimeTicks::Now() - start;
  ASSERT_EQ(snapshot.size(), 1002u);
  const auto id = result->GetDomNodeId();
  auto* changes = MakeGarbageCollected<SurfaceChanges>(GetDocument());
  auto* observer = MutationObserver::Create(changes);
  auto* init = MutationObserverInit::Create();
  init->setSubtree(true);
  init->setChildList(true);
  init->setCharacterData(true);
  init->setAttributes(true);
  observer->observe(root, init, ASSERT_NO_EXCEPTION);

  base::TimeDelta extraction;
  for (int i = 0; i < 100; ++i) {
    result->setTextContent(i % 2 ? String("Saved") : String("Saving"));
    UpdateAllLifecyclePhasesForTest();
    const auto tick = base::TimeTicks::Now();
    changes->Deliver(observer->takeRecords(), *observer);
    for (auto key : changes->changed_) {
      Node* node = Node::FromDomNodeId(key);
      if (node && node->isConnected() && node->GetLayoutObject())
        snapshot.Set(key, node->textContent());
    }
    extraction += base::TimeTicks::Now() - tick;
    EXPECT_EQ(changes->changed_.size(), 1u);
    EXPECT_TRUE(changes->changed_.Contains(id));
    changes->changed_.clear();
  }
  observer->disconnect();
  EXPECT_EQ(snapshot.at(id), String("Saved"));
  RecordProperty("initial_read_us", std::to_string(scan.InMicroseconds()));
  RecordProperty("100_reads_us", std::to_string(extraction.InMicroseconds()));
}
}  // namespace
}  // namespace blink
