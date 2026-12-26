# Experimental Blink renderer measurement

This is a separate source prototype for Chromium's renderer test suite. It uses Blink's native node identifiers, layout objects and mutation records to read a text update directly. No CDP link or injected script participates. The test intentionally measures only text extraction for one existing node. It does not implement navigation, removal, a production IPC transport, browser input, or a complete semantic tree.

This optional test has not been built or run. Que uses stock Chromium over CDP. The reported results exclude this experiment.

In a separate [Chromium build environment](https://chromium.googlesource.com/chromium/src/+/main/docs/mac_build_instructions.md), copy agent_surface_test.cc to third_party/blink/renderer/core/dom and list it under blink_core_tests_dom in dom/build.gni. Build and run from the Chromium src directory.

```sh
autoninja -C out/Default blink_unittests
out/Default/blink_unittests --gtest_filter=AgentSurfaceTest.* --gtest_output=xml:blink-agent.xml
```

The initial_read_us property covers extraction from 1,002 laid-out elements. The 100_reads_us property covers consumption of queued mutation records and targeted reads, excluding mutation and layout costs. Compare these only with equivalent in-renderer reads. They cannot establish end-to-end speed.

Reference interfaces are [Blink PageTestBase](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/core/testing/page_test_base.h) and [Blink MutationObserver](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/core/dom/mutation_observer.h).
