import React, { useState, useEffect } from 'react';

function formatIstTime() {
  return new Date().toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
}

/**
 * Isolated 1s clock leaf component so parent layouts (Header, WaiterView)
 * do not re-render every second on mobile and tablet devices.
 */
export function LiveClock({ suffix = '' }) {
  const [timeStr, setTimeStr] = useState(formatIstTime);

  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setTimeStr(formatIstTime());
    }, 1000);
    return () => clearInterval(id);
  }, []);

  return <>{timeStr}{suffix}</>;
}
