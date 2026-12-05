/** Optimize only explicit requests to add ordinary slides to a particular existing deck. */
export function isPresentationExpansion(text: string | undefined): boolean {
  if (!text || !/\.pptx?\b|\bpptx?\b|powerpoint|presentation|\bdeck\b|\bslides?\b|幻灯片|演示[文稿]|简报|汇报稿/i.test(text)) return false;
  if (/\.pptx[》"'”]?\s*(?:和|与|及|、|以及|and|&)\s*[^。；;\n]{1,70}\.pptx|(?:两|多|几|三)份(?:已有|现有|原有)?(?:稿件|简报|演示|PPT)|\b(?:both|two|multiple|several) (?:source |existing )?(?:decks|presentations)\b/i.test(text)) return false;
  if (/如何|怎么(?:用|把|做)|为什么|(?:分析|解释|说明).{0,8}(?:原因|耗时|为什么)|(?:只|仅)(?:需|要)?(?:分析|检查|解释|建议|给.*方案)|先给.{0,8}(?:方案|建议)|不要(?:编辑|执行|修改)|\b(?:how (?:to|can|do|would|should)|why (?:is|are|did|does)|advi[sc]e|without (?:editing|modifying)|do not (?:edit|modify))\b/i.test(text)) return false;
  if (/\.(?:[cm]?js|tsx?|py|ps1|csv|xlsx?|docx?|png|jpe?g|svg)\b|https?:\/\/|脚本|联网|检索|抓取|外部(?:数据|材料)|(?:根据|读取|分析|参考|结合).{0,18}(?:附件(?!中?的?(?:PPT|幻灯片))|表格|数据源|PDF)|\b(?:script|spreadsheet|dataset|attachments?|research|search the web|(?:using|read|from) (?:the |an? )?(?:attached )?pdf)\b|(?:合并|拼接|融合).{0,15}(?:稿|幻灯片|演示|PPT)|\b(?:merge|combine)\b/i.test(text)) return false;
  // Preserving charts already in the source is compatible; authoring new graphics is not.
  const requested = text.replace(/(?:保留|保全|保持|沿用)[^。；，,;\n]{0,28}?(?:已有|现有|原有|原稿|原来的|原始)[^。；，,;\n]{0,18}?(?:图表|图形|图片|插图)/gi, "")
    .replace(/(?:keep|retain|preserve)\s+(?:(?:all|the|original|existing|source|its)\s+)+(?:charts?|graphics?|images?|illustrations?)/gi, "");
  if (/图表|图形|图解|插图|配图|图片|动画|流程图|时间轴|可视化|自定义(?:版式|布局)|\b(?:charts?|graphs?|graphics?|diagrams?|images?|illustrations?|animations?|infographic|custom (?:layout|design))\b/i.test(requested)) return false;
  const source = /底稿|原稿|现有|已有|这(?:份|个|套)|(?:从|这)\s*\d+\s*页|该(?:份|套)?(?:PPT|简报|演示)|当前(?:目录|文件夹|的)?|\.pptx\b|\b(?:existing|current|original|this|attached|my|the) (?:slide )?(?:deck|presentation|slides|pptx?)\b/i;
  const expand = /(?:扩(?:写|充|展|增|成|至|为|到)|增补|新增|追加|加上|补上|插入|补充|增加|加)[^。！？;\n]{0,38}(?:页|幻灯片)|\b(?:add|append|insert|extend|expand)\b[^.!?;\n]{0,85}\b(?:slides?|pages?|deck|presentation)\b/i;
  return source.test(text) && expand.test(text);
}

export function hasInspectedSource(content: unknown): boolean {
  if (typeof content !== "string") return false;
  try {
    const deck = JSON.parse(content);
    return typeof deck?.source_path === "string" && /\.pptx$/i.test(deck.source_path) &&
      typeof deck.source_sha256 === "string" && /^[a-f\d]{64}$/i.test(deck.source_sha256) &&
      Number.isSafeInteger(deck.page_count) && deck.page_count > 0 && Array.isArray(deck.slides) && deck.slides.length === deck.page_count;
  } catch { return false; }
}
