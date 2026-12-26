// The Event screens follow the edition (src/shared/mode.ts). Every Event entry point asks here.
import { appMode } from './mode';

export function eventFeaturesEnabled(): boolean {
  return appMode().edition === 'event';
}
