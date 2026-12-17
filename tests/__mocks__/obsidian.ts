export class TAbstractFile {
  path: string;
  name: string;

  constructor(path = "") {
    this.path = path;
    this.name = path.split("/").pop() ?? path;
  }
}

export class TFile extends TAbstractFile {
  basename: string;
  extension: string;

  constructor(path = "") {
    super(path);
    const dotIdx = this.name.lastIndexOf(".");
    this.basename = dotIdx >= 0 ? this.name.slice(0, dotIdx) : this.name;
    this.extension = dotIdx >= 0 ? this.name.slice(dotIdx + 1) : "";
  }
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];

  constructor(path = "", children: TAbstractFile[] = []) {
    super(path);
    this.children = children;
  }
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

export class Modal {}
export class Notice {}
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
