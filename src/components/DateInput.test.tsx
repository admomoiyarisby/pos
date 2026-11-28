// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vite-plus/test";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { useState } from "react";
import DateInput, { parseTypedDateInput } from "#/components/DateInput";

afterEach(cleanup);

function Harness({ initial = "" }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <DateInput value={value} onChange={setValue} aria-label="Tanggal" calendarLabel="Kalender" />
      <output data-testid="committed">{value}</output>
    </>
  );
}

const field = () => screen.getByLabelText<HTMLInputElement>("Tanggal");
const committed = () => screen.getByTestId("committed").textContent;

describe("parseTypedDateInput", () => {
  it("reads the displayed DD/MM/YYYY order and canonical ISO alike", () => {
    expect(parseTypedDateInput("06/11/2026")).toBe("2026-11-06");
    expect(parseTypedDateInput("6/11/2026")).toBe("2026-11-06");
    expect(parseTypedDateInput("06-11-2026")).toBe("2026-11-06");
    expect(parseTypedDateInput("2026-11-06")).toBe("2026-11-06");
    expect(parseTypedDateInput("06112026")).toBe("2026-11-06");
    expect(parseTypedDateInput("6112026")).toBe("2026-11-06");
  });

  it("rejects impossible and half-typed dates", () => {
    expect(parseTypedDateInput("31/02/2026")).toBeNull();
    expect(parseTypedDateInput("06/1")).toBeNull();
    expect(parseTypedDateInput("2026-13-01")).toBeNull();
  });
});

describe("DateInput", () => {
  it("renders the committed ISO day in the locale's DD/MM/YYYY order", () => {
    render(<Harness initial="2026-11-06" />);
    expect(field().value).toBe("06/11/2026");
    expect(field().type).toBe("text");
  });

  it("lets a whole date be typed in one edit and commits canonical ISO", () => {
    render(<Harness />);
    fireEvent.change(field(), { target: { value: "06/11/2026" } });
    expect(committed()).toBe("2026-11-06");
    // The raw text survives while the user is still in the field.
    expect(field().value).toBe("06/11/2026");
  });

  it("does not commit a partial date", () => {
    render(<Harness initial="2026-11-06" />);
    fireEvent.change(field(), { target: { value: "07/11" } });
    expect(field().value).toBe("07/11");
    expect(committed()).toBe("2026-11-06");
  });

  it("snaps back to the committed date when an invalid attempt blurs", () => {
    render(<Harness initial="2026-11-06" />);
    fireEvent.change(field(), { target: { value: "31/02/2026" } });
    expect(committed()).toBe("2026-11-06");
    fireEvent.blur(field());
    expect(field().value).toBe("06/11/2026");
  });

  it("commits a cleared field as an empty value", () => {
    render(<Harness initial="2026-11-06" />);
    fireEvent.change(field(), { target: { value: "" } });
    expect(committed()).toBe("");
  });

  it("keeps the calendar picker as an alternative to typing", () => {
    render(<Harness initial="2026-11-06" />);
    const picker = document.querySelector<HTMLInputElement>('input[type="date"]');
    expect(picker).not.toBeNull();
    fireEvent.change(picker!, { target: { value: "2026-12-01" } });
    expect(committed()).toBe("2026-12-01");
    expect(field().value).toBe("01/12/2026");
    expect(screen.getByRole("button", { name: "Kalender" })).toBeTruthy();
  });

  it("clamps typed dates to the min and max bounds", () => {
    function BoundedHarness() {
      const [value, setValue] = useState("2026-11-06");
      return (
        <>
          <DateInput
            value={value}
            onChange={setValue}
            min="2026-11-01"
            max="2026-11-25"
            aria-label="Tanggal"
          />
          <output data-testid="committed">{value}</output>
        </>
      );
    }
    render(<BoundedHarness />);
    fireEvent.change(field(), { target: { value: "31/12/2026" } });
    expect(committed()).toBe("2026-11-25");
    fireEvent.change(field(), { target: { value: "01/01/2026" } });
    expect(committed()).toBe("2026-11-01");
  });

  it("submits canonical ISO under name while showing the locale text", () => {
    render(<DateInput name="date" value="2026-11-06" onChange={() => {}} aria-label="Tanggal" />);
    expect(field().value).toBe("06/11/2026");
    const hidden = document.querySelector<HTMLInputElement>('input[name="date"]');
    expect(hidden?.type).toBe("hidden");
    expect(hidden?.value).toBe("2026-11-06");
  });
});
