/* global document, navigator, window, setTimeout */
const shot = document.querySelector("#shot");
const preview = shot.querySelector("img");
const original = preview.alt;
const links = document.querySelectorAll("figcaption a");
for (const link of links) {
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    shot.href = preview.src = link.href;
    preview.alt = link.dataset.alt || original;
    for (const item of links) item.removeAttribute("aria-current");
    link.setAttribute("aria-current", "true");
  });
}

const copy = document.querySelector("button");
if (navigator.clipboard) {
  copy.hidden = false;
  copy.setAttribute("aria-live", "polite");
  copy.addEventListener("click", async () => {
    const command = copy.previousElementSibling;
    try {
      await navigator.clipboard.writeText(command.textContent);
      copy.textContent = "Copied";
    } catch {
      window.getSelection().selectAllChildren(command);
      copy.textContent = "Copy manually";
    }
    setTimeout(() => {
      copy.textContent = "Copy";
    }, 2500);
  });
}
