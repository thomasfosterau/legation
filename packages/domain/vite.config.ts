import { packageConfig } from "../../vite.package.ts";

export default packageConfig({
  entries: {
    index: "src/index.ts",
    Collections: "src/Collections.ts",
    Reads: "src/Reads.ts",
    Commands: "src/Commands.ts",
  },
});
