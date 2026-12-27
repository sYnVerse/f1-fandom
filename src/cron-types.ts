import { F1ApiContext, ScheduleRace } from './f1-api';
import { TeamDriversRegistry } from './team-drivers-registry';
import { GpPageSection } from './sync-kv';

export interface RoundTiming {
  isQualiConcluded: boolean;
  isSprintQualiConcluded: boolean;
  isFp1Concluded: boolean;
  isFp2Concluded: boolean;
  isFp3Concluded: boolean;
  isBackgroundTime: boolean;
  sprintEndTime: Date | null;
  isSprintConcluded: boolean;
  raceEndTime: Date;
  isRaceConcluded: boolean;
}

export interface CronContext {
  env: any;
  domain: string;
  apiEndpoint: string | undefined;
  proxySecret: string | undefined;
  apiCtx: F1ApiContext;
  schedule: ScheduleRace[];
  now: Date;
  statsSyncEnabled: boolean;
  stintReprocessPending: boolean;
  sprintFormatReprocessPending: boolean;
  careerReprocessOnly: boolean;
  teamDriversRegistry: TeamDriversRegistry | null;
  getSession: () => Promise<any>;
}

export interface RoundSyncState {
  round: number;
  race: any;
  raceName: string;
  timing: RoundTiming;
  isFinalRound: boolean;
  gpCareerKey: string;
  sprintCareerKey: string;
  gpCareerTemplateSynced: boolean;
  sprintCareerTemplateSynced: boolean;
  statsTemplatesSynced: boolean;
  gpPageSectionState: Record<GpPageSection, boolean>;
  gpPageFullySynced: boolean;
  careerStandingsBehind: boolean;
  allowContentRepair: boolean;
  allowQualiTimesRepair: boolean;
  needGpPage: boolean;
  needQuali: boolean;
  needGpResults: boolean;
  needSprintResults: boolean;
  needStandings: boolean;
  needDrivers: boolean;
  needSprintQuali: boolean;
  latestConcluded: number;
}

export interface RoundData {
  qualiResults: any[];
  gpResults: any[];
  sprintResults: any[];
  sprintQualiResults: any[];
  drivers: any[];
  currentDrivers: any[];
  prevDrivers: any;
  currentConstructors: any[];
  prevConstructors: any;
}

export interface GpPageBuildState {
  cron: CronContext;
  state: RoundSyncState;
  data: RoundData;
  gpPageTitle: string;
  racingKey: string;
  isNewPage: boolean;
  updatedContent: string;
  changes: string[];
  pendingSections: GpPageSection[];
  pdfText: string | null;
  pdfLoaded: boolean;
}
