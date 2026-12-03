import { useState } from "react";

export default function Counter({ initial = 0 }) {
  const [count, setCount] = useState(initial);
  return (
    <div className="counter">
      <button type="button" aria-label="decrement" onClick={() => setCount((c) => c - 1)}>
        -
      </button>
      <span data-testid="count">{count}</span>
      <button type="button" aria-label="increment" onClick={() => setCount((c) => c + 1)}>
        +
      </button>
    </div>
  );
}
