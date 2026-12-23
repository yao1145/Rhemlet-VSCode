# Slider & Formula Quickstart

Adjust the parameters below to watch the computed total, unit cost, and projection update in real time.

<panel title="Pricing Controls">
<slider bind="units" label="Quantity" initial="12" min="1" max="100" step="1">
<number bind="unitPrice" label="Unit price (USD)" initial="20">
<toggle bind="annual" label="Apply 15% annual discount">
</panel>

<computed name="subtotal" value="{{ units * unitPrice }}">
<computed name="discountRate" value="{{ annual ? 0.15 : 0 }}">
<computed name="discountAmount" value="{{ subtotal * discountRate }}">
<computed name="total" value="{{ subtotal - discountAmount }}">

## Summary

- **Quantity**: {{ units }} units at {{ formatCurrency(unitPrice, 'USD', 2) }} each
- **Subtotal**: {{ formatCurrency(subtotal, 'USD', 2) }}
- **Discount**: {{ annual ? formatCurrency(discountAmount, 'USD', 2) + ' (15% annual)' : 'None' }}
- **Estimated Total**: **{{ formatCurrency(total, 'USD', 2) }}**

The effective formula is:

$$
\text{Total} = Q \times P \times (1 - d)
$$

<if when="{{ total >= 1000 }}">
<alert tone="info" title="Volume threshold reached">
Orders of {{ formatCurrency(1000, 'USD', 0) }} or more qualify for consolidated shipping.
</alert>
</if>
<else>
<alert tone="info" title="Standard order">
Add {{ formatCurrency(1000 - total, 'USD', 2) }} more to reach the consolidated shipping threshold.
</alert>
</else>

<chart kind="bar" title="Cost Breakdown">
| Component | Amount |
| --- | ---: |
| Subtotal | {{ subtotal }} |
| Discount | {{ discountAmount }} |
| Final Total | {{ total }} |
</chart>
