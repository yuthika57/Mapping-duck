import {
  solveSpringLayout,
  type SpringLayoutRequest,
  type SpringLayoutResponse,
} from "./springLayout";

// Keep worker typing local; the app's DOM tsconfig need not add WebWorker globals.
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<SpringLayoutRequest>) => void) | null;
  postMessage: (response: SpringLayoutResponse) => void;
};

scope.onmessage = ({ data }) => {
  const { generation, input } = data;
  try {
    scope.postMessage({ generation, positions: solveSpringLayout(input) });
  } catch {
    scope.postMessage({ generation, error: "Spring unavailable." });
  }
};
