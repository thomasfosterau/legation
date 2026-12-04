import { packageConfig } from "../../vite.package.ts";

export default packageConfig({
  entries: {
    index: "src/index.ts",
    Sessions: "src/Sessions.ts",
    Agent: "src/Agent.ts",
    "node/index": "src/node/index.ts",
  },
});
