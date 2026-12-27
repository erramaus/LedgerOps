import { useLayoutEffect, useRef } from "react";

export function usePageScroll(page: string) {
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [page]);
}

export function useDetailScroll(detail: string | null) {
  const previous = useRef(detail);
  const listPosition = useRef<number | null>(null);
  const lastListPosition = useRef(0);

  useLayoutEffect(() => {
    if (previous.current === null) lastListPosition.current = window.scrollY;
    const remember = () => {
      if (previous.current === null) lastListPosition.current = window.scrollY;
    };
    window.addEventListener("scroll", remember, { passive: true });
    return () => window.removeEventListener("scroll", remember);
  }, []);

  useLayoutEffect(() => {
    const before = previous.current;
    if (before === detail) return;
    if (before === null) listPosition.current = lastListPosition.current;
    previous.current = detail;
    if (detail !== null) {
      window.scrollTo(0, 0);
    } else {
      window.scrollTo(0, listPosition.current ?? 0);
      listPosition.current = null;
    }
  }, [detail]);
}
