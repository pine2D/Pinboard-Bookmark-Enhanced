// One source for the conversion tests and the offline reader. Keep actual URL
// shapes until after extraction: data URIs take different image cleanup paths.
function extractProjectHtml(edit) {
  const baseUrl = "https://project.invalid/atlas/";
  const source = new DOMParser().parseFromString(`<!doctype html>
    <html lang="en"><head><title>Atlas</title></head><body>
    <nav><img src="${baseUrl}map.svg" width="20" height="20" alt="Home"></nav>
    <article><h1>Atlas</h1>
    <p>Atlas keeps a local map of the trails around the ferry landing. Download a copy before you leave the dock. The map includes the walking time to each stop, even when the last boat has left.</p>
    <table><tr>
      <td valign="top"><strong>12 km</strong><br>Trail</td>
      <td valign="top"><strong>45 min</strong><br>From the pier<br>to the ridge</td>
    </tr></table>
    <p align="center"><a href="build"><img src="${baseUrl}build.svg" alt="Build"></a> ·
      <a href="license"><img src="${baseUrl}license.svg" alt="License"></a> ·
      <a href="source"><img src="${baseUrl}source.svg" alt="Source"></a><br>Maintained by the ferry crew.</p>
    <p align="center"><a href="download"><img src="${baseUrl}get.svg" width="160" height="28" alt="Download"></a>
      <a href="guide"><img src="${baseUrl}guide.svg" width="160" alt="Guide"></a></p>
    <p>Last update by <img src="${baseUrl}lee.svg" width="20" height="20" alt="Lee"> Lee.
      The eastern path now passes behind the new shelter.<img width="1" height="1" src="${baseUrl}pixel.gif"></p>
    <table><thead><tr><th>Route</th><th align="right">Steps</th></tr></thead>
      <tbody><tr><td>Pier</td><td align="right">42</td></tr>
      <tr><td>Ridge</td><td align="right">1250</td></tr></tbody></table>
    <p><img src="${baseUrl}map.svg" width="500" height="220" alt="Trail map"></p>
    <p>Follow the blue line from the old pier. The footbridge is narrow, so wait for people coming down the hill before you cross.</p>
    </article></body></html>`, "text/html");
  if (edit) edit(source);
  const clone = pbpCloneDocumentForExtract(source);
  pbpNormalizeLazyImages(clone, baseUrl);
  pbpUpgradeSrcsetImages(clone, baseUrl);
  pbpPreDefuddleNormalize(clone, baseUrl);
  const content = new Defuddle(clone, { url: baseUrl }).parse().content;
  return { source, content, baseUrl };
}

function extractProjectSample(edit) {
  const { source, content, baseUrl } = extractProjectHtml(edit);
  const markdown = htmlToMarkdown(content, { baseUrl });
  const parse = html => new DOMParser().parseFromString(html, "text/html");
  return { source, extracted: parse(content), markdown, rendered: parse(renderMarkdown(markdown)) };
}

// Only the offline reader replaces resources. Use the actual extracted HTML
// handoff so the preview itself performs the source-to-Markdown conversion.
function offlineProjectSource() {
  const { content, baseUrl } = extractProjectHtml();
  const doc = new DOMParser().parseFromString(content, "text/html");
  const svg = (w, h, body) => "data:image/svg+xml;base64," + btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">' + body + '</svg>');
  const label = (text, color, w = 94, h = 20) => svg(w, h,
    '<rect width="100%" height="100%" rx="4" fill="' + color + '"/>' +
    '<text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" font-family="sans-serif" ' +
    'font-weight="600" font-size="' + Math.round(h * .56) + '" fill="white">' + text + '</text>');
  const pictures = {
    "build.svg": label("Build OK", "#176348"),
    "license.svg": label("MIT", "#46546a", 64),
    "source.svg": label("Source", "#233145"),
    "get.svg": label("Download", "#a73d13", 320, 56),
    "guide.svg": label("Trail guide", "#153d64", 320, 56),
    "lee.svg": svg(160, 160, '<circle cx="80" cy="80" r="80" fill="#23425a"/><path fill="#fff" d="M55 33h18v75h39v17H55z"/>'),
    "map.svg": svg(500, 220,
      '<rect width="500" height="220" fill="#e6edd9"/><path fill="#a4d3dd" d="M0 0h93q-25 38 13 96t-2 124H0z"/>' +
      '<path stroke="#e0c796" stroke-width="16" fill="none" d="M135 0l28 90 84 141M249 138l171-25 38-113"/>' +
      '<path stroke="#275792" stroke-width="6" fill="none" d="M84 134l66-26 99 30 79-85 76 9"/>' +
      '<g fill="#143b67"><circle cx="84" cy="134" r="8"/><circle cx="404" cy="62" r="8"/>' +
      '<text font-family="sans-serif" font-size="18"><tspan x="66" y="168">Pier</tspan><tspan x="380" y="40">Ridge</tspan></text></g>')
  };
  for (const img of doc.images) {
    const name = new URL(img.src).pathname.split("/").pop();
    if (!Object.hasOwn(pictures, name)) throw new Error("缺少本地样图 " + name);
    img.src = pictures[name];
  }
  return { baseUrl, contentHtml: doc.body.innerHTML };
}
