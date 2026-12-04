import { packageConfig } from "../../vite.package.ts";

export default packageConfig({
  entries: {
    index: "src/index.ts",
    DevtoolsServer: "src/DevtoolsServer.ts",
    DevtoolsVite: "src/DevtoolsVite.ts",
  },
});
