FROM node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 AS build
WORKDIR /work/components/spreadsheets
COPY compat/suite.json /tmp/suite.json
RUN commit="$(node -p "require('/tmp/suite.json').platform.commit")" && \
    git init -q /tmp/platform && \
    git -C /tmp/platform fetch -q --depth 1 https://github.com/fuzzypeanut/fuzzypeanut "$commit" && \
    test "$(git -C /tmp/platform rev-parse FETCH_HEAD)" = "$commit" && \
    git -C /tmp/platform archive FETCH_HEAD components/design-system/src components/sdk-typescript/src | tar -x -C /work && \
    rm -rf /tmp/platform
COPY package.json package-lock.json ./
RUN npm ci && ln -s spreadsheets/node_modules ../node_modules
COPY . .
RUN npm run check && npm test && npm run build && npm run build:native

FROM scratch
COPY --from=build /work/components/spreadsheets/dist-native /dist
