/** Résultat de la comparaison du contenu d'un commit avec une branche cible. */
export type VerdictKind =
  /** La cible contient déjà les modifications. */
  | 'content'
  /** Un commit de la cible a le même diff. */
  | 'patch'
  /** Même message sur la cible, mais contenu différent. */
  | 'differs'
  /** Seule une partie des fichiers est reportée. */
  | 'partial'
  /** Reporté puis annulé. */
  | 'reverted'
  /** Il ne reste qu'une version de pom, que la cible a déjà changée à sa façon. */
  | 'version'
  | 'missing'
  /** Manquant, et le cherry-pick risque un conflit. */
  | 'conflict';

export type FileState = 'present' | 'absent' | 'conflict' | 'version';

export interface FileDiff {
  path: string;
  state: FileState;
  /** Extrait du diff du commit, pour les fichiers non reportés. */
  lines: string[];
}

export interface Verdict {
  kind: VerdictKind;
  matchId?: string;
  files: FileDiff[];
  /** La version d'un pom diffère : l'utilisateur peut choisir laquelle garder. */
  versionChoice?: boolean;
  /** Empreinte du diff : deux commits identiques ne sont appliqués qu'une fois. */
  patch: string;
}

export const isReported = (v: Verdict) => v.kind === 'content' || v.kind === 'patch';

export const FILE_STATE_LABEL: Record<FileState, string> = {
  present: 'reporté',
  absent: 'manquant',
  conflict: 'différent (conflit possible)',
  version: 'version du pom différente',
};

export const VERDICT_LABEL: Record<VerdictKind, string> = {
  content: 'contenu présent',
  patch: 'même diff',
  differs: 'À vérifier : même message, contenu différent',
  partial: 'Reporté en partie',
  reverted: 'Annulé sur la cible (revert)',
  version: 'Version du pom différente : à vérifier',
  missing: 'Manquant',
  conflict: 'Manquant · conflit possible',
};
