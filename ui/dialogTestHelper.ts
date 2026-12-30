import {vi} from "vitest";
export function mockMediaDialog() {
  class Dialog extends HTMLDialogElement {
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
    }
  }
  const create = document.createElement.bind(document);
  return vi.spyOn(document, "createElement").mockImplementation((name, options) => {
    const element = create(name, options);
    if (name === "dialog") Object.setPrototypeOf(element, Dialog.prototype);
    return element;
  });
}
