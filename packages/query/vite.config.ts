import { packageConfig } from "../../vite.package.ts";

export default packageConfig({
  entries: {
    index: "src/index.ts",
    Filter: "src/Filter.ts",
    Live: "src/Live.ts",
    Reads: "src/Reads.ts",
  },
});
