import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { InputBase, NumberInput, Popover } from '@mantine/core';
import { InlineDateTimePicker } from '@mantine/dates';

import { useOpenSpaceApi } from '@/api/hooks';
import { dateStringUTC, isDateValid } from '@/redux/time/util';
import { dateToOpenSpaceTimeString } from '@/util/time';

interface Props {
  value: number;
  setPropertyValue: (value: number) => void;
  readOnly: boolean;
}

/**
 * @param time - OpenSpace UTC timestamp (`YYYY-MM-DDTHH:mm:ss.SSS` or a SPICE
 *   calendar string for years outside the usual ISO range).
 * @returns `YYYY-MM-DD HH:mm:ss.SSS` in UTC, with a signed extended year if needed.
 *   Omitting the zone keeps the picker from shifting the time to the local zone.
 */
function toPickerValue(time: string): string {
  const date = new Date(dateStringUTC(time));
  if (!isDateValid(date)) {
    throw Error(`Could not parse time: ${time}`);
  }
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * @param time - UTC picker value in `YYYY-MM-DD HH:mm:ss` format, optionally
 *   followed by exactly three fractional digits (`.SSS`). The year may be signed.
 * @returns A SPICE UTC timestamp without a zone suffix (`YYYY-MM-DDTHH:mm:ss.SSS`),
 *   using an explicit A.D. or B.C. era for years before 100.
 */
function toOpenSpaceValue(time: string): string {
  const match = time.match(/^([-+]?\d+)-(\d+)-(\d+) (\d+):(\d+):(\d+)(?:\.(\d{3}))?$/);
  if (!match) {
    throw Error(`Could not parse time: ${time}`);
  }
  const [year, month, day, hours, minutes, seconds, milliseconds = 0] = match
    .slice(1)
    .filter((part) => part !== undefined)
    .map(Number);

  // Picker months are 1–12, while Date.UTC uses 0–11.
  const date = new Date(
    Date.UTC(2000, month - 1, day, hours, minutes, seconds, milliseconds)
  );
  // Set the year separately since Date.UTC maps the years 0-99 to 1900-1999
  date.setUTCFullYear(year);
  return dateToOpenSpaceTimeString(date);
}

export function TimeView({ value, setPropertyValue, readOnly }: Props) {
  const { t } = useTranslation('components', {
    keyPrefix: 'property.numeric-property.time-view'
  });

  const [timeValue, setTimeValue] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [milliseconds, setMilliseconds] = useState<number | string>(0);
  const [hasError, setHasError] = useState(false);

  const requestId = useRef<symbol | null>(null);
  const luaApi = useOpenSpaceApi();

  const disabled = readOnly || !luaApi || timeValue === null;

  useEffect(() => {
    const request = Symbol();
    requestId.current = request;
    setDraft(null);
    setTimeValue(null);
    setHasError(false);

    if (!luaApi) {
      return;
    }

    const api = luaApi;
    async function updateTimeValue() {
      try {
        const converted = await api.time.convertTime(value);
        if (typeof converted !== 'string') {
          throw Error('Time conversion did not return a UTC timestamp');
        }
        if (request === requestId.current) {
          setTimeValue(toPickerValue(converted));
        }
      } catch {
        if (request === requestId.current) {
          setHasError(true);
        }
      }
    }

    void updateTimeValue();
    return () => {
      requestId.current = null;
    };
  }, [luaApi, value, readOnly]);

  function togglePicker() {
    if (draft !== null || !timeValue) {
      setDraft(null);
      return;
    }

    // Mantine edits whole seconds. Keep the fractional part in its own input.
    const [dateTime, fraction] = timeValue.split('.');
    setDraft(dateTime);
    setMilliseconds(Number(fraction));
  }

  async function applyTime() {
    if (disabled || !draft || milliseconds === '') {
      return;
    }

    setDraft(null);
    setHasError(false);
    const newTimeValue = `${draft}.${String(milliseconds).padStart(3, '0')}`;
    if (newTimeValue === timeValue) {
      return;
    }

    const request = Symbol();
    requestId.current = request;
    try {
      const converted = await luaApi.time.convertTime(toOpenSpaceValue(newTimeValue));
      if (request !== requestId.current) {
        return;
      }
      if (typeof converted !== 'number' || !Number.isFinite(converted)) {
        throw Error('Time conversion did not return J2000 seconds');
      }
      setPropertyValue(converted);
    } catch {
      if (request === requestId.current) {
        setHasError(true);
      }
    }
  }

  return (
    <Popover
      opened={draft !== null && !disabled}
      onDismiss={() => setDraft(null)}
      position={'bottom-start'}
      trapFocus
      returnFocus
    >
      <Popover.Target>
        <InputBase
          component={'button'}
          type={'button'}
          pointer
          multiline
          flex={1}
          disabled={disabled}
          error={hasError && t('conversion-error')}
          onClick={togglePicker}
        >
          {timeValue && `${timeValue} UTC`}
        </InputBase>
      </Popover.Target>
      <Popover.Dropdown>
        <InlineDateTimePicker
          value={draft}
          onChange={setDraft}
          withSeconds
          onSubmit={applyTime}
          submitButtonProps={{
            'aria-label': t('apply'),
            disabled: milliseconds === ''
          }}
        />
        <NumberInput
          label={t('milliseconds')}
          value={milliseconds}
          onChange={setMilliseconds}
          min={0}
          max={999}
          allowDecimal={false}
          allowNegative={false}
          allowLeadingZeros={false}
          clampBehavior={'strict'}
          mt={'xs'}
        />
      </Popover.Dropdown>
    </Popover>
  );
}
