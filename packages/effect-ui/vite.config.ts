import { packageConfig } from "../../vite.package.ts";

export default packageConfig({
  entries: {
    index: "src/index.ts",
    StreamQuery: "src/StreamQuery.ts",
    MutationCommand: "src/MutationCommand.ts",
    HostSignals: "src/HostSignals.ts",
  },
});
