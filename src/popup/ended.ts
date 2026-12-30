import { toDateString } from '../dates';
import { t } from '../messaging';
import { endedDate, type ProjectDates } from '../projectDates';

/** "Ended Dec 23" for a project that ended before `date`, the day the time is for, else ''. */
export const endedLabel = (project: ProjectDates | null | undefined, date: string): string => {
    const end = endedDate(project, date, toDateString(new Date()), chrome.i18n.getUILanguage());
    return end && t('popup_ended', end);
};
