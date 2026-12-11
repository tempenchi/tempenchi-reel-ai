import { mount } from "svelte";
import App from "./App.svelte";
import { resolveEditorBootstrap } from "./editor-bootstrap";

const target = document.getElementById("app");
if (!target) throw new Error("エディターの表示先 #app がありません");
const bootstrap = resolveEditorBootstrap(
  window.EDITOR_SESSION,
  import.meta.env.DEV,
  window.location.origin,
);

if (!bootstrap) {
  const error = document.createElement("section");
  error.setAttribute("role", "alert");
  const heading = document.createElement("h1");
  heading.textContent = "編集セッションを開けません";
  const message = document.createElement("p");
  message.textContent =
    "編集セッションがありません。サーバーから /editor-next/ を開き直してください。";
  error.append(heading, message);
  target.replaceChildren(error);
} else {
  mount(App, { target, props: bootstrap });
}
