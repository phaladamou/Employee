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

  it("routes verification and execution verbs as missions", () => {
    expect(classifyInput("Demande-moi de vérifier l'état du système")).toBe("mission");
    expect(classifyInput("Exécute system_synopsis")).toBe("mission");
    expect(classifyInput("Fais un git_log pour voir")).toBe("mission");
    expect(classifyInput("Lance les tests")).toBe("mission");
    expect(classifyInput("Affiche le README")).toBe("mission");
    expect(classifyInput("Run the test suite")).toBe("mission");
  });

  it("never routes self-questions as missions", () => {
    expect(classifyInput("que fais-tu ?")).toBe("conversation");
    expect(classifyInput("Qu'est-ce que tu fais en ce moment ?")).toBe("conversation");
    expect(classifyInput("what are you doing?")).toBe("conversation");
  });

  it("routes research questions as missions", () => {
    expect(classifyInput("Qui est Sigil Wen ?")).toBe("mission");
    expect(classifyInput("Who is Satoshi?")).toBe("mission");
    expect(classifyInput("Qu'est-ce que ERC-8004 ?")).toBe("mission");
    expect(classifyInput("C'est quoi Ink React ?")).toBe("mission");
    expect(classifyInput("Parle-moi de Sigil Wen")).toBe("mission");
    expect(classifyInput("Recherche des informations sur X et résume")).toBe("mission");
  });

  it("keeps self-knowledge questions conversational", () => {
    expect(classifyInput("Qui es-tu ?")).toBe("conversation");
    expect(classifyInput("C'est quoi ton nom ?")).toBe("conversation");
    expect(classifyInput("Parle-moi de toi")).toBe("conversation");
    expect(classifyInput("Who are you?")).toBe("conversation");
  });

  it("routes search nouns as missions", () => {
    expect(classifyInput("Fais une recherche sur X")).toBe("mission");
    expect(classifyInput("Lance une recherche web")).toBe("mission");
  });
});

describe("isSmallTalk", () => {
  it("ignores inbox framing when counting", () => {
    expect(isSmallTalk("[Message from operator]: bonjour")).toBe(true);
    expect(isSmallTalk("[Message from operator]: salut, quelle heure est-il ?")).toBe(false);
  });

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

  it("sends greetings with substance to the agent", () => {
    expect(isSmallTalk("salut, quelle heure est-il ?")).toBe(false);
    expect(isSmallTalk("hello, what do you know about X?")).toBe(false);
    expect(isSmallTalk("merci, dis-m'en plus")).toBe(false);
  });
});
