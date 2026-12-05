/** Keep PowerPoint-specific instructions and schemas out of unrelated model requests. */
export function mentionsPresentation(value: unknown): boolean {
  if (typeof value === "string") return /powerpoint|pptx?gen|\.ppt[xm]\b|\bpptx?\b|presentation|slide[\s-]*deck|\bslides?\b|幻灯片|演示稿|演示文稿|简报|汇报稿/i.test(value);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(mentionsPresentation);
  const fields = value as Record<string, unknown>;
  if (fields.type === "image" || fields.type === "base64") return false;
  return Object.values(fields).some(mentionsPresentation);
}

export function isPowerPointTool(name: string): boolean {
  return ["InspectPowerPoint", "ComposePowerPoint", "ReviewPowerPoint"].includes(name);
}

export function presentationTools<T extends { name: string }>(tools: T[], relevant: boolean): T[] {
  return relevant ? tools : tools.filter(tool => !isPowerPointTool(tool.name));
}

export type ExpansionTool = "InspectPowerPoint" | "ComposePowerPoint";

export function presentationToolMenu<T extends { name: string }>(
  tools: T[] | undefined, relevant: boolean, expansionTool: ExpansionTool | undefined, planning: boolean,
): { tools: T[] | undefined; expansionTool?: ExpansionTool } {
  const available = tools && presentationTools(tools, relevant || Boolean(expansionTool));
  if (planning || !["InspectPowerPoint", "ComposePowerPoint"].every(name => available?.some(tool => tool.name === name))) {
    return { tools: available };
  }
  return {
    tools: expansionTool ? available?.filter(tool => tool.name === expansionTool) : available,
    expansionTool,
  };
}
