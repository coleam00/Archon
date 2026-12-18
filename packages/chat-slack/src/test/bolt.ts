import { slack } from './driver';
export const LogLevel = { ERROR: 'error' };
export const webApi = {
  ErrorCode: { PlatformError: 'slack_webapi_platform_error' },
};
export class App {
  constructor() {
    return slack;
  }
}
