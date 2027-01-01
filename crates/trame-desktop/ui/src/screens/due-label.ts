import { todayMark } from "../page/todo-marks.ts";

function daysUntil(due: string, today: string) {
  return Math.round((Date.parse(due) - Date.parse(today)) / 86_400_000);
}
export const dueTone = (due: string, today = todayMark()) => {
  const days = daysUntil(due, today);
  return days < 0 ? "late" : days <= 3 ? "soon" : "later";
};
export const dueLabel = (due: string, today = todayMark()) => {
  const days = daysUntil(due, today);
  if (days < 0) return `${-days} day${days === -1 ? "" : "s"} late`;
  if (days < 2) return days === 0 ? "today" : "tomorrow";
  if (days < 7) return `in ${days} days`;
  const date = new Date(due + "T00:00:00");
  return `${new Intl.DateTimeFormat("en", {weekday:"short"}).format(date)} ${date.getDate()}`;
};
