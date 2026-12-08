export interface JSONField {
    name: string;
    value?: object;
}

export function objectToJsonFieldArray(data: object): JSONField[] {
    const array: JSONField[] = [];
    for (const name in data) {
        if (Object.prototype.hasOwnProperty.call(data, name)) {
            const value = data[name];
            array.push({ name, value });
        }
    }
    return array;
}

/**
 * Converts a list of templated fields to an object.
 * Fields with value `null`/`undefined` are omitted; other falsy values (`false`, `0`, `""`) are kept.
 */
export function jsonFieldArrayToObject(array: JSONField[]): object {
    const data = {};
    for (const field of array) {
        if (field.value !== null && field.value !== undefined) {
            data[field.name] = field.value;
        }
    }
    return data;
}
