import { packageConfig } from "../../vite.package.ts";

export default packageConfig({
  entries: { index: "src/index.ts", Overlay: "src/Overlay.ts" },
});
