#include <stdio.h>
#include "local.h"

#define MAX_POINTS 16
#define SCALE(x) ((x) * 2)

typedef unsigned long Size;
typedef struct Point Point;

struct Point {
	int x;
	int y;
};

union Value {
	int integer;
	double real;
};

enum Color {
	RED,
	GREEN = 2,
	BLUE
};

int add(int a, int b);
static const char *label(const struct Point *point);

int add(int a, int b) {
	return a + b;
}

static const char *label(const struct Point *point) {
	(void)point;
	return "point";
}
