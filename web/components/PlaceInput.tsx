"use client";

import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { SERVER_URL } from "@/lib/useStream";

export type Place = { label: string; lat: number; lon: number; detail?: string };
type Props = {
  label: string; value: string; selected: Place | null; onEdit: (text: string) => void;
  onSelect: (place: Place) => void; placeholder?: string; localSearch?: (query: string) => Place[];
};

export default function PlaceInput({ label, value, selected, onEdit, onSelect, placeholder, localSearch }: Props) {
  const id = useId();
  const [focused, setFocused] = useState(false);
  const [request, setRequest] = useState<{ query: string; matches: Place[]; failed?: boolean }>();
  const [active, setActive] = useState(-1);
  const query = value.trim();
  const open = focused && !selected && query.length >= 3 && !/^-?\d+(\.\d+)?,/.test(query);
  const matches = !open ? [] : localSearch ? localSearch(query) : request?.query === query ? request.matches : [];

  useEffect(() => {
    if (!open || localSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(SERVER_URL + "/api/places?q=" + encodeURIComponent(query), { signal: controller.signal });
        if (!res.ok) throw new Error("Search unavailable");
        const data: { places: Place[] } = await res.json();
        if (!controller.signal.aborted) setRequest({ query, matches: data.places });
      } catch {
        if (!controller.signal.aborted) setRequest({ query, matches: [], failed: true });
      }
    }, 450);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [localSearch, open, query]);

  function select(place: Place) {
    onSelect(place);
    setFocused(false);
    setActive(-1);
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      if (open) { event.preventDefault(); setFocused(false); }
    } else if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive(i => (i < 0 ? (delta > 0 ? 0 : matches.length - 1) : (i + delta + matches.length) % matches.length));
    } else if (event.key === "Enter" && matches[active]) {
      event.preventDefault();
      select(matches[active]);
    }
  }

  return <div className="ge-place">
    <label htmlFor={id}>{label}</label>
    <input id={id} role="combobox" aria-autocomplete="list" aria-expanded={open}
      aria-controls={open ? id + "-results" : undefined} aria-activedescendant={matches[active] ? id + "-option-" + active : undefined}
      autoComplete="off" maxLength={160} required value={value} placeholder={placeholder} onFocus={() => setFocused(true)}
      onBlur={() => { setFocused(false); setActive(-1); }}
      onChange={e => { setFocused(true); setActive(-1); onEdit(e.target.value); }}
      onKeyDown={keyDown} />
    {open && <div className="ge-place-popup">
      <ul id={id + "-results"} role="listbox" aria-label={label + " suggestions"}>
        {matches.map((place, i) => <li key={place.label + place.lat + place.lon} role="option"
          aria-selected={i === active} id={id + "-option-" + i}
          onMouseDown={e => e.preventDefault()} onClick={() => select(place)}>
          {place.label}{place.detail && <small>{place.detail}</small>}
        </li>)}
      </ul>
      {!matches.length && <p role="status">{localSearch ? "No matching sample places." : request?.query !== query ? "Searching…" : request.failed
        ? "Suggestions unavailable. Submit a place name or coordinates." : "No matching places."}</p>}
    </div>}
  </div>;
}

