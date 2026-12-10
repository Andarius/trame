import { todayMark } from "../page/todo-marks";

function daysUntil(due: string) {
  return Math.round((Date.parse(due) - Date.parse(todayMark())) / 86_400_000);
}
export const dueTone = (due: string) => (daysUntil(due) < 0 ? "late" : daysUntil(due) <= 3 ? "soon" : "later");
export const dueLabel = (due: string) => {
  const days = daysUntil(due);
  if (days < 0) return `${-days} day${days === -1 ? "" : "s"} late`;
  if (days < 2) return days === 0 ? "today" : "tomorrow";
  if (days < 7) return `in ${days} days`;
  const date = new Date(due + "T00:00:00");
  return `${new Intl.DateTimeFormat("en", {weekday:"short"}).format(date)} ${date.getDate()}`;
};
