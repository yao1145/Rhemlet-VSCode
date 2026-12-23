# Damped Harmonic Oscillators: Interactive Lecture Notes

This lecture covers the equation of motion for a linear damped harmonic oscillator, its three damping regimes, energy dissipation, and discrete numerical simulation. Adjust the physical parameters in the control panel to update every formula readout, table, chart, and curve simultaneously.

## 1. Physical Model

Consider a block of mass $m$ attached to a linear spring with stiffness $k$ and a viscous damper with coefficient $c$. Applying Newton's second law along the horizontal displacement coordinate $x(t)$ yields:

$$
m \frac{d^2 x}{dt^2} + c \frac{dx}{dt} + k x = 0
$$

Dividing through by $m > 0$ puts the equation in canonical form using the undamped natural angular frequency $\omega_0$ and damping ratio $\zeta$:

$$
\ddot{x} + 2 \zeta \omega_0 \dot{x} + \omega_0^2 x = 0, \qquad \omega_0 = \sqrt{\frac{k}{m}}, \qquad \zeta = \frac{c}{2\sqrt{km}}
$$

<panel title="Oscillator Parameters">
<slider bind="mass" label="Mass m (kg)" initial="2" min="0.5" max="10" step="0.5">
<slider bind="stiffness" label="Spring stiffness k (N/m)" initial="18" min="2" max="50" step="1">
<slider bind="damping" label="Damping coefficient c (N·s/m)" initial="2.4" min="0" max="25" step="0.2">
<number bind="amplitude" label="Initial displacement x0 (m)" initial="1" min="0.1" max="5" step="0.1">
</panel>

<computed name="omega0" value="{{ sqrt(stiffness / mass) }}">
<computed name="criticalC" value="{{ 2 * sqrt(stiffness * mass) }}">
<computed name="zeta" value="{{ damping / criticalC }}">
<computed name="regime" value="{{ zeta == 0 ? 'Undamped' : (zeta < 1 ? 'Underdamped' : (zeta == 1 ? 'Critically damped' : 'Overdamped')) }}">
<computed name="omegaD" value="{{ zeta < 1 ? omega0 * sqrt(1 - zeta * zeta) : 0 }}">
<computed name="period0" value="{{ 2 * pi / omega0 }}">
<computed name="periodD" value="{{ omegaD > 0 ? 2 * pi / omegaD : 0 }}">
<computed name="initialEnergy" value="{{ 0.5 * stiffness * amplitude * amplitude }}">
<computed name="qFactor" value="{{ zeta > 0 ? 1 / (2 * zeta) : 0 }}">
<computed name="decayRate" value="{{ damping / (2 * mass) }}">

### Live Parameter Readout

| Quantity | Symbol | Current Value | Units |
| --- | --- | ---: | --- |
| Natural angular frequency | $\omega_0$ | {{ formatNumber(omega0, 3) }} | rad/s |
| Critical damping | $c_{\text{crit}}$ | {{ formatNumber(criticalC, 3) }} | N·s/m |
| Damping ratio | $\zeta$ | {{ formatNumber(zeta, 3) }} | dimensionless |
| Decay rate | $\alpha$ | {{ formatNumber(decayRate, 3) }} | s⁻¹ |
| Natural period | $T_0$ | {{ formatNumber(period0, 3) }} | s |
| Damped period | $T_d$ | {{ omegaD > 0 ? formatNumber(periodD, 3) : '—' }} | s |
| Initial mechanical energy | $E_0$ | {{ formatNumber(initialEnergy, 3) }} | J |
| Quality factor | $Q$ | {{ zeta > 0 ? formatNumber(qFactor, 2) : '∞' }} | dimensionless |

Current classification: **{{ regime }}** (<badge tone="{{ zeta < 1 ? 'success' : 'warning' }}">{{ regime }}</badge>).

## 2. Characteristic Equation and Regimes

Substituting the trial solution $x(t) = e^{r t}$ into the homogeneous ODE yields the quadratic characteristic equation:

$$
r^2 + 2 \zeta \omega_0 r + \omega_0^2 = 0
$$

Its roots are:

$$
r_{1,2} = -\zeta \omega_0 \pm \omega_0 \sqrt{\zeta^2 - 1}
$$

The sign of the discriminant $\zeta^2 - 1$ separates the response into three qualitative regimes:

1. **Underdamped ($\zeta < 1$)**: complex conjugate roots produce decaying sinusoidal oscillations at frequency $\omega_d = \omega_0 \sqrt{1 - \zeta^2}$.
2. **Critically damped ($\zeta = 1$)**: a repeated real root yields the fastest return to equilibrium without oscillation.
3. **Overdamped ($\zeta > 1$)**: two distinct negative real roots produce a monotonic decay governed by the slower exponential tail.

<if when="{{ zeta < 1 }}">
<alert tone="info" title="Underdamped behavior active">
The system oscillates at **{{ formatNumber(omegaD, 3) }} rad/s** while the envelope decays as $e^{-{{ formatNumber(decayRate, 2) }} t}$.
</alert>
</if>
<else>
<alert tone="warning" title="Non-oscillatory regime active">
With $\zeta = {{ formatNumber(zeta, 3) }} \ge 1$, displacement returns toward zero without crossing equilibrium repeatedly.
</alert>
</else>

### Conceptual Solution Flow

<diagram bind="selectedStage" initial="params" label="Modeling workflow" direction="right">
<node id="params" label="1. Parameters">
Choose mass $m$, stiffness $k$, and damping $c$.
</node>
<node id="roots" label="2. Roots">
Compute $\omega_0 = {{ formatNumber(omega0, 2) }}$ and $\zeta = {{ formatNumber(zeta, 2) }}$.
</node>
<node id="classify" label="3. Regime">
Classify response: **{{ regime }}**.
</node>
<node id="response" label="4. Response">
Sample displacement, velocity, and stored energy over time.
</node>
<edge from="params" to="roots" label="canonical form">
<edge from="roots" to="classify" label="discriminant">
<edge from="classify" to="response" label="evaluate">
</diagram>

## 3. Displacement Envelope Plot

The plot below shows the underdamped approximation using the active `amplitude`, `decayRate`, and `omega0` parameters alongside the exponential envelope curves.

<plot min="0" max="10" points="400" label="Displacement and envelope" x-label="t (s)" y-label="x (m)">
$$ y = \mathrm{amplitude} \cdot e^{-\mathrm{decayRate} \cdot x} \cos(\mathrm{omega0} \cdot x) $$
$$ y = \mathrm{amplitude} \cdot e^{-\mathrm{decayRate} \cdot x} $$
$$ y = -\mathrm{amplitude} \cdot e^{-\mathrm{decayRate} \cdot x} $$
</plot>

<tabs bind="activeSection" label="Analytical derivations">
<tab value="underdamped" label="Underdamped">
When $0 \le \zeta < 1$, the displacement with zero initial velocity ($\dot{x}(0) = 0$) is:

$$
x(t) = x_0 e^{-\zeta \omega_0 t} \left( \cos(\omega_d t) + \frac{\zeta}{\sqrt{1 - \zeta^2}} \sin(\omega_d t) \right)
$$

The logarithmic decrement between consecutive peaks spaced by $T_d$ equals $\delta = \frac{2\pi\zeta}{\sqrt{1 - \zeta^2}}$.
</tab>
<tab value="critical" label="Critically damped">
When $\zeta = 1$, the repeated root $r = -\omega_0$ yields:

$$
x(t) = (A + B t) e^{-\omega_0 t}
$$

For $x(0) = x_0$ and $\dot{x}(0) = 0$, the constants evaluate to $A = x_0$ and $B = \omega_0 x_0$.
</tab>
<tab value="overdamped" label="Overdamped">
When $\zeta > 1$, define $\gamma = \omega_0 \sqrt{\zeta^2 - 1}$. The two real roots are $r_1 = -\zeta\omega_0 + \gamma$ and $r_2 = -\zeta\omega_0 - \gamma$, producing:

$$
x(t) = C_1 e^{r_1 t} + C_2 e^{r_2 t}
$$

The slower root $r_1$ dominates the settling time at large $t$.
</tab>
</tabs>

## 4. Reference Materials Dataset

The typed dataset below compares damping ratios achieved when pairing the active mass and stiffness with standard laboratory damper cartridges.

<dataset name="cartridges" key="code" types="string,string,number,number">

| code | material | cValue | tempLimitC |
| --- | --- | ---: | ---: |
| D-01 | Silicone 50 cSt | 1.2 | 120 |
| D-02 | Silicone 200 cSt | 3.6 | 140 |
| D-03 | Mineral Oil ISO 68 | 6.0 | 95 |
| D-04 | Pneumatic Valve A | 9.5 | 80 |
| D-05 | Eddy Current Copper | 12.0 | 180 |
| D-06 | Eddy Current Al-6061 | 15.8 | 160 |
| D-07 | Elastomer Shore 50A | 20.5 | 70 |
| D-08 | Heavy Hydraulic | 28.0 | 110 |

</dataset>

<slider bind="maxTempReq" label="Minimum temperature rating (°C)" initial="80" min="60" max="180" step="5">
<computed name="compatibleCartridges" value="{{ filter(cartridges, item['tempLimitC'] >= maxTempReq) }}">
<computed name="cValues" value="{{ map(compatibleCartridges, item['cValue']) }}">

Compatible cartridges meeting $\ge {{ maxTempReq }}^\circ\text{C}$: **{{ len(compatibleCartridges) }}** (mean $c$: **{{ len(compatibleCartridges) > 0 ? formatNumber(average(cValues), 2) : 'N/A' }} N·s/m**).

<data-table label="Compatible damper cartridges" rows="{{ compatibleCartridges }}" key="{{ item['code'] }}" searchable sortable page-size="5">
<column label="Code" value="{{ item['code'] }}" summary="count">
<column label="Material" value="{{ item['material'] }}">
<column label="Damping c" value="{{ item['cValue'] }}" format="number" digits="1" summary="average">
<column label="Resulting ζ" value="{{ item['cValue'] / criticalC }}" format="number" digits="3">
<column label="Temp Limit (°C)" value="{{ item['tempLimitC'] }}" format="number" digits="0">
</data-table>

<chart kind="bar" title="Damping Coefficient by Compatible Cartridge" rows="{{ compatibleCartridges }}">
<column label="Code" value="{{ item['code'] }}">
<column label="Damping c" value="{{ item['cValue'] }}">
</chart>

## 5. Discrete Time-Step Sampling

Use the slider below to inspect the mechanical energy envelope at integer-second intervals from $t = 0$ through $t = 9$.

<slider bind="sampleCount" label="Number of time steps" initial="10" min="4" max="20" step="1">
<computed name="timeSteps" value="{{ range(0, sampleCount) }}">

<data-table label="Energy decay samples" rows="{{ timeSteps }}" key="{{ item }}" page-size="10">
<column label="t (s)" value="{{ item }}" format="number" digits="0">
<column label="Envelope (m)" value="{{ amplitude * exp(-decayRate * item) }}" format="number" digits="4">
<column label="Upper Energy Bound (J)" value="{{ initialEnergy * exp(-2 * decayRate * item) }}" format="number" digits="3">
<column label="Remaining (%)" value="{{ exp(-2 * decayRate * item) }}" format="percent" digits="1">
</data-table>

<chart kind="area" title="Energy Envelope Over Time" rows="{{ timeSteps }}">
<column label="t (s)" value="{{ item }}">
<column label="Energy (J)" value="{{ initialEnergy * exp(-2 * decayRate * item) }}">
</chart>

## 6. Frequency Response and Quality Factor

When driven by a harmonic force $F(t) = F_0 \cos(\omega t)$, the steady-state amplitude ratio is:

$$
M(r) = \frac{1}{\sqrt{(1 - r^2)^2 + (2 \zeta r)^2}}, \qquad r = \frac{\omega}{\omega_0}
$$

At resonance ($r = 1$), the magnification reduces to $M(1) = \frac{1}{2\zeta} = Q$. Higher damping suppresses the resonant peak at the cost of a wider half-power bandwidth $\Delta\omega \approx \frac{\omega_0}{Q}$.

<slider bind="driveRatio" label="Frequency ratio r = ω / ω0" initial="1" min="0.1" max="3" step="0.1">
<computed name="magnification" value="{{ 1 / sqrt(pow(1 - driveRatio * driveRatio, 2) + pow(2 * zeta * driveRatio, 2)) }}">

At $r = {{ formatNumber(driveRatio, 1) }}$:
- Steady-state magnification $M(r)$ = **{{ formatNumber(magnification, 3) }}**
- Driving angular frequency $\omega$ = **{{ formatNumber(driveRatio * omega0, 3) }} rad/s**

## 7. Code Examples (Inert Fenced Blocks)

The fenced code blocks below illustrate syntax in plain documentation. Because they are inside code fences, tags such as `<slider>` and expressions such as `{{ fakeVariable }}` remain literal text and never trigger compiler diagnostics or create bindings.

```markdown
<!-- ReactiveMD documentation snippet (inert inside fence) -->
<slider bind="nonExistentVar" label="Fake Slider" initial="5" min="0" max="10">
<computed name="ignoredValue" value="{{ doesNotExist * 2 }}">
<macro name="example-macro" params="x">
<card title="{{ x }}">
Total: {{ x }}
</card>
</macro>
<use macro="example-macro" x="demo">
```

~~~python
def simulate_oscillator(m: float, k: float, c: float, x0: float, dt: float = 0.01):
    # Note: template-like text in comments such as {{ value }} stays inert.
    x, v = x0, 0.0
    history = []
    for _ in range(1000):
        a = -(c * v + k * x) / m
        v += a * dt
        x += v * dt
        history.append(x)
    return history
~~~

```typescript
// Literal ReactiveMD syntax inside a TypeScript block must not be highlighted as live tags.
const snippet = `<number bind="ghost" initial="42"> {{ ghost + missingRef }}`;
const nested = `<dataset name="fake" key="id" types="string"></dataset>`;
```

Inline code examples such as `<slider bind="inlineFake">`, `<unknown-widget>`, and `{{ missingBinding }}` also stay literal.

## 8. Guided Verification Checklist

<checklist bind="studyChecks" label="Lecture study checklist">
- [x] Compute natural frequency $\omega_0 = \sqrt{k / m}$
- [ ] Compare critical damping $c_{\text{crit}}$ against each laboratory cartridge
- [ ] Verify energy decay rate equals $2\alpha$ relative to the amplitude decay rate
- [ ] Test frequency ratio $r = 1$ with low and high damping coefficients
</checklist>

<steps bind="labStep" label="Laboratory procedure">
<step value="setup" label="1. Calibrate">
Set initial mass $m = {{ formatNumber(mass, 1) }}$ kg and spring constant $k = {{ formatNumber(stiffness, 0) }}$ N/m with the damper detached.
</step>
<step value="measure" label="2. Measure">
Record ten successive peak displacements and compute the empirical decay rate $\alpha$.
</step>
<step value="fit" label="3. Fit Model">
Compare the fitted damping ratio $\zeta$ against the theoretical value {{ formatNumber(zeta, 3) }}.
</step>
</steps>

## 9. Concept Check

<accordion>
<disclosure label="Why does the energy decay twice as fast as displacement amplitude?">
Mechanical energy scales quadratically with amplitude ($E \propto x_{\max}^2$). Since the envelope behaves as $e^{-\alpha t}$, squaring it gives $e^{-2\alpha t}$.
</disclosure>
<disclosure label="What happens when damping reaches zero (c = 0)?">
When $c = 0$, $\zeta = 0$ and the decay rate vanishes. The system oscillates indefinitely with constant energy $E_0 = \frac{1}{2} k x_0^2$.
</disclosure>
<disclosure label="How does temperature limit affect cartridge selection?">
Higher operating temperatures reduce oil viscosity or damage elastomers. Filtering by `tempLimitC` keeps only cartridges rated above the target environment.
</disclosure>
</accordion>

Doubling the mass $m$ while holding $k$ and $c$ constant changes the critical damping coefficient $c_{\text{crit}} = 2\sqrt{km}$ by what factor?

<quiz answer="b" label="Regime check" explanation="Because critical damping is proportional to the square root of mass, doubling m multiplies it by sqrt(2).">
<option value="a">It stays the same.</option>
<option value="b">It increases by a factor of sqrt(2).</option>
<option value="c">It doubles.</option>
<option value="d">It decreases by half.</option>
</quiz>

## 10. Reference Summary

| Regime | Condition | Typical Application |
| --- | --- | --- |
| Undamped | $\zeta = 0$ | Ideal LC circuits, quartz resonators |
| Underdamped | $0 < \zeta < 1$ | Acoustic systems, mechanical sensors |
| Critically damped | $\zeta = 1$ | Analog meters, precision stage actuators |
| Overdamped | $\zeta > 1$ | Hydraulic door closers, heavy isolators |

Adjust any parameter at the top of the document to re-evaluate the entire lecture instantly.
