# Sample report

<dataset name="samples" key="id" types="string,number">

| id | 数值 |
| --- | ---: |
| A | 10 |
| B | 20 |
| C | 30 |

</dataset>

<number bind="threshold" initial="20" label="Threshold">
<computed name="kept" value="{{ filter(samples, item['数值'] >= threshold) }}">
<computed name="values" value="{{ map(kept, item['数值']) }}">

{{ len(kept) > 0 ? 'Mean: ' + string(average(values)) : 'No valid samples' }}

<data-table label="Samples" rows="{{ kept }}" key="{{ item['id'] }}">
<column label="Sample" value="{{ item['id'] }}">
<column label="Value" value="{{ item['数值'] }}">
</data-table>

<chart kind="line" title="Measurements" rows="{{ kept }}">
<column label="Sample" value="{{ item['id'] }}">
<column label="Value" value="{{ item['数值'] }}">
</chart>
