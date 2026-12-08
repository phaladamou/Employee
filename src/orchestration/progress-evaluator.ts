export interface ProgressEvaluation {
  progress: number;
  objectiveSatisfied: boolean;
  evidence: string;
  confidence: number;
}

export function evaluateProgress(observation: string, missionDescription: string, success: boolean): ProgressEvaluation {
  if (!success) {
    return {
      progress: 10,
      objectiveSatisfied: false,
      evidence: "Tool failed",
      confidence: 0.9,
    };
  }
  const missionLower = missionDescription.toLowerCase();
  const obsLower = observation.toLowerCase();

  // Détecter si la mission demande un comptage
  const wantsCount = missionLower.includes("compte") || missionLower.includes("count") || missionLower.includes("nombre");

  if (wantsCount) {
    // Extraire un nombre de l'observation
    const numberMatch = obsLower.match(/\d+/);
    const foundNumber = numberMatch ? parseInt(numberMatch[0]) : null;
    if (foundNumber !== null) {
      return {
        progress: 100,
        objectiveSatisfied: true,
        evidence: "Count found: " + foundNumber,
        confidence: 0.95,
      };
    }
    return {
      progress: 30,
      objectiveSatisfied: false,
      evidence: "No count yet",
      confidence: 0.3,
    };
  }

  // A successful tool call is progress by definition; keyword matching on
  // output text ("success", "exit_code") misses most tools entirely.
  return {
    progress: 80,
    objectiveSatisfied: true,
    evidence: "Tool succeeded",
    confidence: 0.8,
  };
}
