import { render } from "@solidjs/web";
import { App } from "./components/App";
import { setupPwa } from "./pwa/install";
import "./styles.css";

setupPwa();
render(() => <App />, document.getElementById("root")!);
