# Quarterly Team Budget

Reusable `<macro>` blocks capture each department's headcount and active months, expose those writable bindings through `outputs`, and feed the combined budget summary and cross-field validation below.

<macro name="budget-item" params="title, seats, allowance, travel" outputs="heads, months">
<computed name="total" value="{{ heads * (allowance * months + travel) }}">
<panel title="{{ title }}">
<number bind="heads" label="Headcount" initial="{{ seats }}" min="0" max="200" step="1">
<slider bind="months" label="Active months" initial="3" min="1" max="3" step="1">

Quarterly cost for **{{ title }}**: **{{ formatCurrency(total, 'USD', 0) }}** ({{ heads }} people × {{ months }} months).
</panel>
</macro>

<number bind="budgetCap" label="Quarterly budget cap (USD)" initial="120000" min="10000" max="500000" step="5000">

## Department Allocations

<use macro="budget-item" title="Engineering" seats="{{ 6 }}" allowance="{{ 4200 }}" travel="{{ 1500 }}" bind-heads="engHeads" bind-months="engMonths">
<use macro="budget-item" title="Design" seats="{{ 2 }}" allowance="{{ 3800 }}" travel="{{ 1000 }}" bind-heads="designHeads" bind-months="designMonths">
<use macro="budget-item" title="Operations" seats="{{ 3 }}" allowance="{{ 2900 }}" travel="{{ 800 }}" bind-heads="opsHeads" bind-months="opsMonths">

<computed name="engTotal" value="{{ engHeads * (4200 * engMonths + 1500) }}">
<computed name="designTotal" value="{{ designHeads * (3800 * designMonths + 1000) }}">
<computed name="opsTotal" value="{{ opsHeads * (2900 * opsMonths + 800) }}">
<computed name="grandTotal" value="{{ engTotal + designTotal + opsTotal }}">
<computed name="remaining" value="{{ budgetCap - grandTotal }}">
<computed name="utilization" value="{{ grandTotal / budgetCap }}">

<validation when="{{ grandTotal <= budgetCap }}" message="Total allocation ({{ formatCurrency(grandTotal, 'USD', 0) }}) exceeds the cap ({{ formatCurrency(budgetCap, 'USD', 0) }})." fields="budgetCap engHeads engMonths designHeads designMonths opsHeads opsMonths">

## Combined Summary

| Department | Allocation | Share |
| --- | ---: | ---: |
| Engineering | {{ formatCurrency(engTotal, 'USD', 0) }} | {{ formatPercent(grandTotal > 0 ? engTotal / grandTotal : 0, 1) }} |
| Design | {{ formatCurrency(designTotal, 'USD', 0) }} | {{ formatPercent(grandTotal > 0 ? designTotal / grandTotal : 0, 1) }} |
| Operations | {{ formatCurrency(opsTotal, 'USD', 0) }} | {{ formatPercent(grandTotal > 0 ? opsTotal / grandTotal : 0, 1) }} |
| **Total** | **{{ formatCurrency(grandTotal, 'USD', 0) }}** | **100%** |

Utilization: **{{ formatPercent(utilization, 1) }}** · Remaining headroom: **{{ formatCurrency(remaining, 'USD', 0) }}**.

<progress label="Budget utilization (%)" value="{{ clamp(utilization * 100, 0, 100) }}" max="100">

<chart kind="donut" title="Budget Share by Department">
| Department | Cost |
| --- | ---: |
| Engineering | {{ engTotal }} |
| Design | {{ designTotal }} |
| Operations | {{ opsTotal }} |
</chart>

<chart kind="bar" title="Allocation vs. Cap">
| Metric | Amount |
| --- | ---: |
| Engineering | {{ engTotal }} |
| Design | {{ designTotal }} |
| Operations | {{ opsTotal }} |
| Combined Total | {{ grandTotal }} |
| Budget Cap | {{ budgetCap }} |
</chart>
