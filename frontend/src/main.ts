/**
 * main.ts
 *
 * Bootstraps Vuetify and other plugins then mounts the App`
 */

// Components
import "unfonts.css";
import "@/styles/mobile.scss";
import "@/styles/dialog.scss";
import App from "./App.vue";

// Composables
import { createApp } from "vue";

// Plugins
import { registerPlugins } from "@/plugins";

// Utilities
import { trackVisualViewport } from "@/util/visualViewport";

const app = createApp(App);

registerPlugins(app);
trackVisualViewport();

app.mount("#app");
