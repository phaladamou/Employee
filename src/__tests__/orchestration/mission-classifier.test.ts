import { describe, expect, it } from "vitest";
import { classifyInput, hasActionIntent, isSmallTalk } from "../../orchestration/mission-classifier.js";

describe("classifyInput", () => {
  it("classifies ordinary messages as conversation", () => {
    expect(classifyInput("Hello, how are you?")).toBe("conversation");
  });

  it("classifies mission-prefixed input as a mission", () => {
    expect(classifyInput("mission: inspect the repository")).toBe("mission");
  });

  it("classifies supported action keywords as missions", () => {
    expect(classifyInput("Analyze this project")).toBe("mission");
    expect(classifyInput("Create a new file")).toBe("mission");
    expect(classifyInput("Write the documentation")).toBe("mission");
    expect(classifyInput("Inspect the codebase")).toBe("mission");
    expect(classifyInput("Fix this bug")).toBe("mission");
  });

  it("is case-insensitive", () => {
    expect(classifyInput("ANALYZE THIS PROJECT")).toBe("mission");
    expect(classifyInput("CREATE A FILE")).toBe("mission");
  });

  it("classifies extended action verbs as missions", () => {
    expect(classifyInput("Cherche les fichiers de config")).toBe("mission");
    expect(classifyInput("Liste les dossiers")).toBe("mission");
    expect(classifyInput("Montre-moi le README")).toBe("mission");
    expect(classifyInput("Compte les fichiers")).toBe("mission");
    expect(classifyInput("Find the config file")).toBe("mission");
    expect(classifyInput("Show me the logs")).toBe("mission");
  });

  it("ignores accents when matching", () => {
    expect(classifyInput("Crée un fichier")).toBe("mission");
    expect(classifyInput("Résume le projet")).toBe("mission");
  });
});

describe("isSmallTalk", () => {
  it("detects greetings, thanks and farewells", () => {
    expect(isSmallTalk("bonjour")).toBe(true);
    expect(isSmallTalk("Salut, comment vas-tu ?")).toBe(true);
    expect(isSmallTalk("Hello!")).toBe(true);
    expect(isSmallTalk("merci beaucoup")).toBe(true);
    expect(isSmallTalk("thanks!")).toBe(true);
    expect(isSmallTalk("au revoir")).toBe(true);
    expect(isSmallTalk("bye")).toBe(true);
  });

  it("yields to action intent", () => {
    expect(isSmallTalk("bonjour, crée un fichier")).toBe(false);
    expect(isSmallTalk("salut, liste les dossiers")).toBe(false);
    expect(hasActionIntent("bonjour, crée un fichier")).toBe(true);
  });

  it("rejects plain statements", () => {
    expect(isSmallTalk("the sky is blue")).toBe(false);
    expect(isSmallTalk("history of Rome")).toBe(false);
  });
});
