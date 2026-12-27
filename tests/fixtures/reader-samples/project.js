// One source for the conversion tests and the offline reader. Keep actual URL
// shapes until after extraction: data URIs take different image cleanup paths.
function extractProjectSample(edit) {
  const baseUrl = "https://project.invalid/atlas/";
  const source = new DOMParser().parseFromString(`<!doctype html>
    <html lang="en"><head><base href="${baseUrl}"><title>Atlas</title></head><body>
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
  const markdown = htmlToMarkdown(content, { baseUrl });
  const parse = html => new DOMParser().parseFromString(html, "text/html");
  return { source, extracted: parse(content), markdown, rendered: parse(renderMarkdown(markdown)) };
}
