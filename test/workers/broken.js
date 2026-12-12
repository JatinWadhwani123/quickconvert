// Test-only worker that fails while loading (like a missing native module).
throw new Error("simulated load failure");
