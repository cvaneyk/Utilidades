import { safeSetPreviewHTML } from "./safeHtml";

describe("safeSetPreviewHTML", () => {
  test("preserves rich HTML formatting (headings, lists, quotes, links, alignment) and opens links in new tab", async () => {
    const container = document.createElement("div");
    const html = `
      <h1>Título</h1>
      <ul><li>Item 1</li><li>Item 2</li></ul>
      <ol><li>Uno</li></ol>
      <blockquote><p>Cita destacada</p></blockquote>
      <p style="text-align: center">Centrado</p>
      <p>Visita <a href="https://ejemplo.com">este enlace</a></p>
    `;

    await safeSetPreviewHTML(container, html);

    expect(container.querySelector("h1")?.textContent).toBe("Título");
    expect(container.querySelectorAll("ul li")).toHaveLength(2);
    expect(container.querySelectorAll("ol li")).toHaveLength(1);
    expect(container.querySelector("blockquote")?.textContent).toContain("Cita destacada");
    expect(container.querySelector("p[style]")?.getAttribute("style")).toContain("text-align");

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://ejemplo.com");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("strips dangerous scripts, event handlers, and javascript URLs", async () => {
    const container = document.createElement("div");
    const dirty = `
      <p>Seguro</p>
      <script>window.__xss = true;</script>
      <img src="x" onerror="window.__xss = true" />
      <a href="javascript:alert(1)">Malo</a>
    `;

    await safeSetPreviewHTML(container, dirty);

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")?.getAttribute("onerror")).toBeNull();
    expect(container.querySelector("a")?.getAttribute("href")).toBeNull();
    expect(container.querySelector("p")?.textContent).toBe("Seguro");
  });
});
