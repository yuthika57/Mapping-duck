import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/react";

// findBy/waitFor have their own deadline, independent of Vitest's testTimeout.
// Allow bounded headroom for async rendering on shared CI runners.
configure({ asyncUtilTimeout: 5_000 });
