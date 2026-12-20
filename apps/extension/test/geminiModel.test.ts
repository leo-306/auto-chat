import { describe, expect, it } from "vitest";
import {
  isGeminiModelApplied,
  isGeminiModelTriggerLabel,
  isGeminiThinkingMenuItemLabel,
  matchGeminiModelOption,
  matchGeminiThinkingOption,
  readGeminiModel,
  readGeminiThinking
} from "../src/geminiModel.js";

const MENU = [
  "3.5 Flash-Lite Fastest answers",
  "3.7 Flash All-around help New",
  "3.1 Pro Advanced reasoning",
  "Extended thinking Complex problem solving"
];

describe("readGeminiModel", () => {
  it("认 geminiModel，其次认 model", () => {
    expect(readGeminiModel({ geminiModel: "3.1 Pro" })).toBe("3.1 Pro");
    expect(readGeminiModel({ model: "3.7 Flash" })).toBe("3.7 Flash");
    expect(readGeminiModel({ geminiModel: "  " , model: "3.1 Pro" })).toBe("3.1 Pro");
    expect(readGeminiModel({})).toBeUndefined();
  });
});

describe("matchGeminiModelOption", () => {
  it("带版本号时精确命中那一项", () => {
    expect(matchGeminiModelOption(MENU, "3.1 Pro")).toEqual({ index: 2 });
    expect(matchGeminiModelOption(MENU, "3.7 Flash")).toEqual({ index: 1 });
  });

  it("只写系列名也能命中", () => {
    expect(matchGeminiModelOption(MENU, "Pro")).toEqual({ index: 2 });
    expect(matchGeminiModelOption(MENU, "Flash")).toEqual({ index: 1 });
  });

  it("Flash-Lite 不会被当成 Flash", () => {
    expect(matchGeminiModelOption(MENU, "Flash-Lite")).toEqual({ index: 0 });
    expect(matchGeminiModelOption(MENU, "3.5 flash lite")).toEqual({ index: 0 });
  });

  it("Extended thinking 走文案匹配", () => {
    expect(matchGeminiModelOption(MENU, "Extended thinking")).toEqual({ index: 3 });
  });

  it("找不到时把实际读到的选项写进报错", () => {
    const result = matchGeminiModelOption(MENU, "4.0 Ultra");
    expect(result).toHaveProperty("errorMessage");
    if ("errorMessage" in result) {
      expect(result.errorMessage).toContain("3.1 Pro");
      expect(result.errorMessage).toContain("4.0 Ultra");
    }
  });

  it("下拉是空的时候也给出可读报错", () => {
    const result = matchGeminiModelOption([], "3.1 Pro");
    expect(result).toEqual({ errorMessage: expect.stringContaining("未读到") });
  });
});

describe("isGeminiModelApplied", () => {
  it("触发按钮只剩系列名时也算生效", () => {
    expect(isGeminiModelApplied("Pro", "3.1 Pro")).toBe(true);
    expect(isGeminiModelApplied("Flash", "3.7 Flash")).toBe(true);
  });

  it("系列不一致就算没生效", () => {
    expect(isGeminiModelApplied("Flash", "3.1 Pro")).toBe(false);
    expect(isGeminiModelApplied("Flash", "Flash-Lite")).toBe(false);
    expect(isGeminiModelApplied("", "3.1 Pro")).toBe(false);
  });

  it("两边都有版本号时版本也要对上", () => {
    expect(isGeminiModelApplied("3.5 Flash", "3.7 Flash")).toBe(false);
    expect(isGeminiModelApplied("3.7 Flash", "3.7 Flash")).toBe(true);
  });
});

describe("isGeminiModelTriggerLabel", () => {
  it("认模型下拉，不认尺寸下拉和 Videos chip", () => {
    expect(isGeminiModelTriggerLabel("Flash")).toBe(true);
    expect(isGeminiModelTriggerLabel("Pro")).toBe(true);
    expect(isGeminiModelTriggerLabel("Landscape (16:9)")).toBe(false);
    expect(isGeminiModelTriggerLabel("Videos")).toBe(false);
    expect(isGeminiModelTriggerLabel("")).toBe(false);
  });

  it("认新版「模式选择器」按钮（模型名不再带 Flash/Pro）", () => {
    expect(isGeminiModelTriggerLabel("Hydrogen 打开模式选择器，当前模式为“Hydrogen”")).toBe(true);
    expect(isGeminiModelTriggerLabel("上传和工具")).toBe(false);
  });
});

describe("模式选择器里的模型匹配", () => {
  const MODES = ["自动 根据需求调整回答", "日常帮助 4 Hydrogen", "更深入的分析 4 Neon", "代码和复杂工作 4 Carbon", "思考等级"];
  it("按模型名子串命中", () => {
    expect(matchGeminiModelOption(MODES, "Hydrogen")).toEqual({ index: 1 });
    expect(matchGeminiModelOption(MODES, "carbon")).toEqual({ index: 3 });
  });
  it("触发按钮已是目标模式时视为已应用", () => {
    expect(isGeminiModelApplied("Hydrogen 打开模式选择器，当前模式为“Hydrogen”", "Hydrogen")).toBe(true);
    expect(isGeminiModelApplied("Neon 打开模式选择器，当前模式为“Neon”", "Hydrogen")).toBe(false);
  });
});

describe("思考等级", () => {
  it("读 geminiThinking，其次 thinking", () => {
    expect(readGeminiThinking({ geminiThinking: "低" })).toBe("低");
    expect(readGeminiThinking({ thinking: " high " })).toBe("high");
    expect(readGeminiThinking({})).toBeUndefined();
  });
  it("认「思考等级」菜单入口", () => {
    expect(isGeminiThinkingMenuItemLabel("思考等级")).toBe(true);
    expect(isGeminiThinkingMenuItemLabel("Thinking level")).toBe(true);
    expect(isGeminiThinkingMenuItemLabel("日常帮助 4 Hydrogen")).toBe(false);
  });
  it("按子串匹配选项，找不到时列出读到的选项", () => {
    const levels = ["低 快速、高效", "高 更深入的推理"];
    expect(matchGeminiThinkingOption(levels, "低")).toEqual({ index: 0 });
    expect(matchGeminiThinkingOption(levels, "高")).toEqual({ index: 1 });
    expect(matchGeminiThinkingOption(levels, "中")).toEqual({ errorMessage: expect.stringContaining("低 快速、高效") });
  });
});
