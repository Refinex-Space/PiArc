// A civil date in the task's time zone. UTC instant calculation belongs to the Core preview.
import { useId, useRef, useState } from 'react';
import { DayPicker, type NextMonthButtonProps } from 'react-day-picker';
import { enUS, zhCN } from 'react-day-picker/locale';
import { Button } from '../app/Button.js';
import { useApp, type AppContextValue } from '../app/app-context.js';
import { ClockIcon, ChevronDownIcon } from '../shell/icons.js';
function dateOf(text: string, fallback: Date) {
  const [year, month, day] = text.slice(0, 10).split('-').map(Number);
  return year && month && day ? new Date(year, month - 1, day, 12) : fallback;
}
function iso(date: Date) {
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}
function nextMonth(props: NextMonthButtonProps) {
  return <button {...props} type="button" data-testid="calendar-next-month" />;
}
function timeValue(value: string) {
  const match = /^(\d{1,2}):?(\d{2})$/u.exec(value.trim());
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return undefined;
  return String(match[1]).padStart(2, '0') + ':' + String(match[2]);
}
interface Props {
  value: string;
  onChange: (value: string) => void;
  label: string;
  zone: string;
  withTime?: boolean;
  testId?: string;
}
export function ScheduleDatePicker(props: Props) {
  const { t, locale } = useApp();
  return <ScheduleCalendarControl {...props} t={t} locale={locale} />;
}
export function ScheduleCalendarControl({
  value,
  onChange,
  label,
  zone,
  withTime = false,
  testId,
  t,
  locale,
}: Props & Pick<AppContextValue, 't' | 'locale'>) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null);
  const todayParts = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: zone,
  }).formatToParts(Date.now());
  const part = (k: string) => todayParts.find((p) => p.type === k)?.value ?? '';
  const today = dateOf([part('year'), part('month'), part('day')].join('-'), new Date());
  const chosen = dateOf(value, today);
  const [open, setOpen] = useState(false),
    [day, setDay] = useState(chosen),
    [month, setMonth] = useState(chosen),
    [hour, setHour] = useState(value.slice(11, 16) || '09:00');
  const time = timeValue(hour);
  const spokenDate = new Intl.DateTimeFormat(locale, { dateStyle: 'full' });
  const displayed = value
    ? new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(
        chosen,
      ) + (withTime ? ' · ' + value.slice(11, 16) : '')
    : t('automation.chooseDate');
  const close = () => {
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };
  return (
    <div className="schedule-date-field">
      <span id={id + '-label'}>{label}</span>
      <button
        type="button"
        className="schedule-date-trigger"
        aria-labelledby={id + '-label ' + id + '-value'}
        aria-haspopup="dialog"
        aria-expanded={open}
        popoverTarget={id}
        data-testid={testId}
        ref={trigger}
        onClick={() => {
          setDay(chosen);
          setMonth(chosen);
          setHour(value.slice(11, 16) || '09:00');
        }}
      >
        <ClockIcon />
        <span id={id + '-value'}>{displayed}</span>
        <ChevronDownIcon />
      </button>
      <div
        id={id}
        ref={panel}
        popover="auto"
        role="dialog"
        aria-labelledby={id + '-label'}
        className="schedule-calendar"
        data-testid="schedule-calendar"
        onToggle={(e) => {
          setOpen(e.newState === 'open');
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            if (e.currentTarget.querySelector('select:open')) {
              e.stopPropagation();
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      >
        {open && (
          <>
            <DayPicker
              mode="single"
              required
              selected={day}
              onSelect={setDay}
              month={month}
              onMonthChange={setMonth}
              today={today}
              locale={locale === 'zh-CN' ? zhCN : enUS}
              captionLayout="dropdown"
              navLayout="after"
              startMonth={new Date(Math.min(1900, chosen.getFullYear()), 0)}
              endMonth={new Date(Math.max(2199, chosen.getFullYear()), 11)}
              showOutsideDays
              fixedWeeks
              autoFocus
              weekStartsOn={1}
              labels={{
                labelDayButton: (date, modifiers) =>
                  [
                    spokenDate.format(date),
                    modifiers.today && t('automation.today'),
                    modifiers.selected && t('automation.selectedDate'),
                  ]
                    .filter(Boolean)
                    .join(' · '),
              }}
              components={{ NextMonthButton: nextMonth }}
            />
            {withTime && (
              <div className="schedule-clock">
                <label htmlFor={id + '-time'}>{t('automation.clock')}</label>
                <span>{zone}</span>
                <input
                  id={id + '-time'}
                  data-testid="calendar-time"
                  type="text"
                  inputMode="text"
                  maxLength={5}
                  value={hour}
                  placeholder={t('automation.timeFormat')}
                  aria-invalid={!time}
                  onChange={(e) => {
                    setHour(e.target.value);
                  }}
                  onBlur={() => {
                    if (time) setHour(time);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (time) {
                        onChange(iso(day) + 'T' + time);
                        close();
                      }
                    }
                  }}
                />
              </div>
            )}
            <div className="schedule-calendar-actions">
              <Button
                size="small"
                variant="ghost"
                onClick={() => {
                  setDay(today);
                  setMonth(today);
                }}
              >
                {t('automation.today')}
              </Button>
              <Button
                size="small"
                variant="primary"
                data-testid="calendar-apply"
                disabled={withTime && !time}
                onClick={() => {
                  onChange(iso(day) + (withTime && time ? 'T' + time : ''));
                  close();
                }}
              >
                {t('automation.applyDate')}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
