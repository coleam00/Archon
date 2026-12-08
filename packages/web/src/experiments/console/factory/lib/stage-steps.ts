import type { CuratedView } from './curated-view';

/** One stage of the map: a map card, standing for one or more graph stages. */
export type FactoryStage = CuratedView['stages'][number];
