// Shared with the real extension journey. Keep the first two and final
// blocks stable, and put Crossing far enough away to require a cold jump.
function jumpArticle(length = 220, translated = false) {
  const stops = [
    ["The ferry leaves the landing before sunrise. By the bend, the morning mist still hides the opposite bank.", "渡船赶在日出前离岸。到了河湾，晨雾还遮着对岸。"],
    ["The water is calm. A boy is trying to count the rings left by a swallow.", "水面平静。一个男孩正数燕子掠过水面留下的涟漪。"],
    ["A blue bicycle leans against a coil of rope. Its front wheel turns a little every time the bow dips.", "一辆蓝自行车斜靠着一盘缆绳。船头每沉一下，前轮就跟着转一点。"],
    ["On the bank a line of laundry has caught the sun.", "岸边一排晾晒的衣服已经照到了太阳。"],
    ["At the market steps, two porters are waiting with empty baskets. One holds his hat against his chest. The other has started down the wet stones, finding each foothold with the edge of a shoe.", "市场的石梯上，两个挑夫守着空筐。一个把草帽按在胸前，另一个已经沿着湿漉漉的石头往下挪了，每下一级都先用鞋沿试试脚底。"]
  ];
  const blocks = Array.from({ length }, (_, i) => {
    const line = stops[i % stops.length];
    return translated ? "第 " + (i + 1) + " 站。" + line[1] : "Stop " + (i + 1) + ". " + line[0];
  });
  blocks[0] = translated ? "## 启程" : "## Departure";
  blocks[1] = translated ? "[渡口](#crossing)和一条注释 [1](#fn:1)。" : "[Crossing](#crossing) and a note [1](#fn:1).";
  blocks[Math.floor(length * .72)] = translated ? "## 渡口" : "## Crossing";
  blocks[length - 1] = translated ? "- 末班渡船。[返回](#fnref:1)" : "- The last ferry. [Return](#fnref:1)";
  return blocks.join("\n\n");
}

if (typeof module !== "undefined") module.exports = jumpArticle;
